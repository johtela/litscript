/**
 * # HTML Weaver
 * 
 * When HTML is selected as an output format, the weaver class needs to do more
 * work:
 * 
 *  - Manage TOC loading, saving, and updating.
 *  - Keep track of dynamic code files (see [visualizers](visualizer.html)).
 *  - Convert markdown blocks to HTML. This involves also adding syntax 
 *    highlighting to TypeScript code blocks written inside markdown.
 *  - Call the template to transform HTML snippets into valid web pages.
 *  - Call the [bundler](bundler.html) to pack the dependencies of the
 *    generated HTML files to single JS and CSS files. 
 * 
 * ## Imports
 * 
 * We use [markdown-it][] library to convert markdown to HTML. We customize it
 * with couple of plug-ins that:
 * 
 * - add IDs to heading tags ([markdown-it-named-headings][]), 
 * - provide support for [KaTeX][] math equations ([markdown-it-katex]), 
 * - parse [front matter](front-matter.html) at the beginning of a file 
 *   ([markdown-it-front-matter][]), and
 * 
 * [markdown-it]: https://github.com/markdown-it/markdown-it
 * [markdown-it-named-headings]: https://github.com/rstacruz/markdown-it-named-headings
 * [markdown-it-katex]: https://github.com/waylonflinn/markdown-it-katex
 * [markdown-it-front-matter]: https://github.com/craigdmckenna/markdown-it-front-matter
 * [KaTex]: https://katex.org/
 */
import * as path from 'path'
import * as fs from 'fs'
import ts from 'typescript'
import * as fm from './templates/front-matter'
import * as toc from './templates/toc'
import * as tmp from './templates/template'
import MarkdownIt, { MarkdownIt as MarkdownItInstance } from 'markdown-it'
import { katex } from '@mdit/plugin-katex'
import { minimatch } from 'minimatch'
import mditNamedHeadings from './plugins/markdown-it-named-headings'
import mditFrontMatter from "./plugins/markdown-it-front-matter"
import { HLJSApi } from 'highlight.js'
const hljs = require('highlight.js') as HLJSApi
import * as cfg from './config'
import * as bl from './block-list'
import * as tr from './translators/translators'
import * as wv from './weaver'
import * as bnd from './bundler'
import * as srv from './server'
import * as log from './logging'
import * as util from './utils'
/**
 * This dictionary is used to track which template was used to generate each
 * output file. We need this information to regenerate the pages when a 
 * tempalate, or one of its dependencies is changed.
 */
interface TemplateUsage {
    [path: string]: Set<tr.OutputFile>
}
/**
 * ## Instance Variables
 * 
 * We store inside a `HtmlWeaver` object variables that are needed in the 
 * process.
 */
export class HtmlWeaver extends wv.Weaver {
    /**
     * Reference to the markdown parser.
     */
    private mdit!: MarkdownItInstance
    /**
     * We also keep the active front matter up-to-date. If a source file 
     * contains overrides to the global settings, they will only appear here.
     */
    private frontMatter: fm.FrontMatter | null = null
    /**
     * Is the site directory included under the project directory? I.e. does
     * this project has its own templates.
     */
    private ownTemplates!: boolean
    /**
     * The source directory of the site.
     */
    private siteSrcDir!: string
    /**
     * The output site directory. This contains the compiled templates and 
     * components.
     */
    private siteOutDir!: string
    /**
     * Template usage information.
     */
    private templateUsage: TemplateUsage = {}
    /**
     * The output directory,
     */
    private outDir!: string
    /**
     * Currently open table of contents.
     */
    private toc!: toc.Toc
    /**
     * Flag that tells when we are updating the TOC file.
     */
    private updatingToc = false
    /**
     * The dynamic code files referenced in the markdown are stored in a 
     * dictionary.
     */
    public entries!: bnd.EntryPoints
    /**
     * ## Overriding the Main Method
     * 
     * We override the `generateDocumentation` method to instantiate markdown-it
     * and its plug-ins. 
     */
    override generateDocumentation(prg: ts.Program) {
        this.mdit = new MarkdownIt({ html: true })
        this.mdit.use(katex)
        this.mdit.use(mditNamedHeadings)
        let opts = cfg.getOptions()
        /** 
         * If a front matter block is encountered at the start of a file, we
         * parse it and merge the settings with the global front matter object.
         * Since there might be parsing errors, we need to catch and report
         * them to the calling function. 
         */
        this.mdit.use(mditFrontMatter, (fmstr: string) => {
            try {
                this.frontMatter = JSON.parse(fmstr)
            }
            catch (e) {
                throw e instanceof SyntaxError ?
                    Error("Could not parse front matter. Error: \n" +
                        e.message) : e
            }
        })
        /**
         * Configure [highlight.js][] to omit style class prefixes.
         * 
         * [highlight.js]: https://highlightjs.readthedocs.io/en/latest/index.html
         */
        hljs.configure({
            classPrefix: ''
        })
        /**
         * We initialize the rest of the instance variables defined above.
         */
        this.entries = {}
        /** 
         * We load the TOC before calling the inherited method and save it
         * afterwards, if so requested in configuration. As the last step, we
         * bundle the deployment files.
         */
        let tocFile = path.resolve(opts.outDir, opts.tocFile)
        log.info(`Loading TOC from ${log.Colors.Blue}${opts.tocFile}`)
        this.toc = toc.loadToc(tocFile)
        if (this.toc.length == 0)
            log.warn("TOC not found or empty.")
        /**
         * We find site directory either from the current project directory, or
         * from the LiTScript `lib` directory. We also initialize `outDir` as 
         * it's needed by the template.
         */
        this.siteSrcDir = path.resolve(opts.baseDir, "site/")
        this.siteOutDir = path.resolve(
            cfg.getCompilerOptions().outDir || "./lib", "site/")
        this.ownTemplates = fs.existsSync(this.siteSrcDir)
        if (!this.ownTemplates) {
            this.siteSrcDir = path.resolve(__dirname, "../../site")
            this.siteOutDir = path.resolve(__dirname, "../site")
        }
        this.outDir = opts.outDir
        tr.loadCustomTranslators(path.resolve(this.siteOutDir, "translators"))
        tmp.initialize(this.siteOutDir)
        super.generateDocumentation(prg)
        if (opts.updateToc) {
            log.info(`Saving TOC to ${log.Colors.Blue}${opts.tocFile}`)
            this.updatingToc = true
            toc.saveToc(this.toc, tocFile)
            this.updatingToc = false
        }
        if (opts.bundle)
            bnd.bundle(this.entries)
    }
    /**
     * The output extension is `.html`
     */
    protected override getFileExt() {
        return ".html"
    }
    /**
     * ## Adding TOC Entries
     * 
     * We add new pages to TOC, if the corresponding setting is on in the 
     * configuration, and if the file path is not defined to be excluded.
     */
    protected addTocEntry(relPath: string) {
        let opts = cfg.getOptions()
        if (opts.updateToc &&
            !opts.excludeFromToc.some(glob => minimatch(relPath, glob)))
            toc.addTocEntry(this.toc,
                path.basename(relPath, this.getFileExt()), relPath)
    }
    /**
     * ## Saving Blocks
     * 
     * The HTML conversion is done before blocks are saved. The `outputBlocks` 
     * method overridde first renders the blocks to HTML using a subroutine 
     * defined below.
     */
    protected override outputBlocks(blocks: bl.BlockList, 
        outputFile: tr.OutputFile, rawText: boolean, 
        frontMatter: fm.FrontMatter | null) {
        /**
         * Clear source file level front matter and get the template reference.
         * This ensures that template and project level front matter is loaded.
         */
        let opts = cfg.getOptions()
        let contents = [...blocks].map(b => b.contents).join("")
        if (!rawText) {
            this.frontMatter = null
            contents = this.mdToHtml(contents)
            frontMatter = this.frontMatter || frontMatter 
        }
        if (frontMatter)
            cfg.mergeOptions(opts.frontMatter, frontMatter)
        else
            frontMatter = opts.frontMatter
        /**
         * The translator fills in a list of render calls which is passed 
         * with the current `codeFile` to the `generateScripts` function. This 
         * function returns a script block that loads and calls the dynamic 
         * code. 
         */
        let [ scripts, styles ] = this.scriptsAndStyles(
            outputFile.relTargetPath, frontMatter, opts.serve)
        /**
         * Front matter, TOC, page contents, file path, and scripts are then 
         * passed to the templating engine which constucts the outputted web 
         * page. 
         */
        let [main, path] = tmp.generate(frontMatter, this.toc, contents, styles, 
            scripts, outputFile.fullTargetPath, outputFile.relTargetPath, 
            this.siteSrcDir, this.siteOutDir, this.outDir)
        this.entries[main] = path
        this.addTocEntry(outputFile.relTargetPath)
        this.addTemplateUsage(main, outputFile)
    }
    /**
     * ## Reacting to Changes in Output Files
     * 
     * Notify changes to live reloading for changed output files.
     */
    protected override outputFileChanged(outFile: tr.OutputFile) {
        srv.notifyChanges([ "/" + outFile.relTargetPath ])
    }
    /**
     * Reweave all files, if toc file changes. Make sure that we are not 
     * updating the TOC ourselves before triggering the weaving.
     */
    protected override tocFileChanged(tocFile: string) {
        if (!this.updatingToc) {
            this.toc = toc.loadToc(tocFile)
            this.processAllFiles()
            srv.notifyChanges(Object.values(this.outputMap).map(of =>
                "/" + of.relTargetPath))
        }
    }
    /**
     * ## Handling Changes to Templates
     * 
     * In the first run we add all the templates used by the weaver in a 
     * dictionary.
     */
    private addTemplateUsage(tempName: string, outputFile: tr.OutputFile) {
        if (this.ownTemplates) {
            let usages = this.templateUsage[tempName]
            if (!usages)
                this.templateUsage[tempName] = new Set([outputFile])
            else if (!usages.has(outputFile))
                usages.add(outputFile)
        }
    }
    /**
     * Return file path for the given template name. 
     */
    private templatePath(templateName: string): string | undefined {
        let res = path.resolve(this.siteSrcDir, 'site/pages/', templateName)
        if (!fs.existsSync(res))
            return
        let stats = fs.statSync(res)
        return res + (stats.isDirectory() ? "/index.ts" : ".ts")
    }
    /**
     * Add templates that depend on the given file (name) to the given list.
     * List items remain unique, and contain no duplicates.
     */
    private addDependentTemplates(prg: ts.SemanticDiagnosticsBuilderProgram,
        fileName: string, templates: string[]) {
        for (let temp in this.templateUsage)
            if (!templates.includes(temp)) {
                let tempPath = this.templatePath(temp)
                let tempSrc = tempPath ? prg.getSourceFile(tempPath) : undefined
                if (tempPath && tempSrc && 
                    (util.samePath(fileName, tempPath) ||
                    prg.getAllDependencies(tempSrc).includes(fileName)))
                    templates.push(temp)
            }
    }
    private regenTemplateDependents(templates: string[]) {
        let changed = this.templateUsage[templates[0]]
        for (let i = 1; i < templates.length; ++i)
            for (let outputFile of this.templateUsage[templates[i]])
                changed.add(outputFile)
        for (let outputFile of changed)
            if (outputFile.sourceKind == tr.SourceKind.typescript)
                this.reprocessSourceFile(outputFile.source as ts.SourceFile)
            else
                this.reprocessOtherFile(outputFile)
    }
    /**
     * When program changes we check, if the file referenced by any of the used
     * templates. If so, we regenerate also the output files that depend on the
     * changed template(s).
     */
    override programChanged(prg: ts.EmitAndSemanticDiagnosticsBuilderProgram,
        complete?: (prg: ts.EmitAndSemanticDiagnosticsBuilderProgram) => void) {
        let changedTemps: string[] = []
        let siteSrcDir = path.resolve(this.siteSrcDir, "site")
        let d = prg.getSemanticDiagnosticsOfNextAffectedFile()
        while (d) {
            let aff = d.affected
            if ((aff as ts.SourceFile).kind) {
                let source = aff as ts.SourceFile
                this.reprocessSourceFile(source)
                if (util.isInsideDir(source.fileName, siteSrcDir))
                    this.addDependentTemplates(prg, source.fileName, 
                        changedTemps)    
            }
            else
                this.generateDocumentation(aff as ts.Program)
            d = prg.getSemanticDiagnosticsOfNextAffectedFile()
        }
        complete?.(prg)
        if (changedTemps.length > 0) {
            tmp.clearCache(this.siteOutDir)
            this.regenTemplateDependents(changedTemps)
        }
    }
    /**
     * ### Rendering HTML
     *
     * We use a custom markdown-it renderer to convert fenced TypeScript code
     * blocks to HTML.   
     */
    private mdToHtml(contents: string): string {
        /**
         * We save the default fence renderer in order to restore it 
         * afterwards.
         */
        let defaultFence = this.mdit.renderer.rules.fence
        /** 
         * Now we define our custom renderer. It checks if a fenced code
         * block has a language designator. If it has, we call a subroutine 
         * that converts the code to HTML and adds syntax hightlighting. 
         * Othwerwise we call the default renderer. 
         */
        this.mdit.renderer.rules.fence = 
            (tokens, index, options, env, self) => {
                let token = tokens[index]
                let infos = token.info.trim().toLowerCase().split(/\s+/)
                if (infos.length > 0 && infos[0]) {
                    try {
                        return this.syntaxHighlightFencedCode(token.content, 
                            infos[0])
                    }
                    catch (e) {
                        if (e instanceof Error)
                            log.warn("Syntax highlighting failed: " + e.message)
                    }
                }
                return defaultFence ? 
                    defaultFence(tokens, index, options, env, self) :
                    self.renderToken(tokens, index, options)
            }
        /**
         * We will also customize table rendering so that wide tables will 
         * work in small screens (add scrolling).
         */
        this.mdit.renderer.rules.table_open = 
            (tokens, index, options, env, self) => 
                '<div style="overflow: auto">\n<table>'
        this.mdit.renderer.rules.table_close =
            (tokens, index, options, env, self) => '</table>\n</div>'
        /**
         * Before rendering the markdown we must concatenate the blocks 
         * together.
         */
        contents = this.mdit.render(contents)
        /** 
         * Finally we restore the default renderer and return the result. 
         */
        this.mdit.renderer.rules.fence = defaultFence
        return contents
    }
    /**
     * We make use of [highlight.js][] when converting the code snippet 
     * defined in a fenced block to HTML. We map `jsonc` language to
     * `json` as highlight.js does not recognize it.
     */
    private syntaxHighlightFencedCode(code: string, language: string) {
        let opts = cfg.getOptions()
        if (language == "jsonc")
            language = "json"
        let res = hljs.highlight(code, { language })
        return bl.htmlHeader + res.value.trimEnd() + bl.htmlFooter
    }
    /**
     * ### Adding Modules and Styles
     * 
     * The helper function below adds the JS/TS modules and CSS style files
     * referenced by the front matter to a list of `script` and stylesheet
     * `link`s. It also adds both modules and styles to the `entries` dictionary 
     * maintained in this class. This dictionary is used to define the bundle
     * root files.
     */
    private scriptsAndStyles(relPath: string, frontMatter: fm.FrontMatter,
        live: boolean): [ string, string ] {
        let mainJs = `dist/${frontMatter.pageTemplate}.js`
        let mainCss = `dist/${frontMatter.pageTemplate}.css`
        let scripts: string[] = [ 
            `<script src="${tmp.relLink(relPath, mainJs)}"></script>` ]
        let styleSheets: string[] = [
            `<link rel="stylesheet" href="${tmp.relLink(relPath, mainCss)}" />` ]
        frontMatter.modules?.forEach(module => {
            let modObj: fm.Module = typeof module == 'string' ?
                { path: module, type: 'script' } : module
            let name = path.basename(modObj.path, '.ts')
            name = bnd.addEntry(this.entries, name, modObj.path)
            if (modObj.type == 'script') {
                let scriptFile = 'dist/' + name + '.js'
                scripts.push(`<script src="${tmp.relLink(relPath, scriptFile)
                    }"></script>`)
            }
        })
        if (live)
            scripts.push(this.liveReload)
        frontMatter.styles?.forEach(style => {
            let name = path.basename(style, '.css')
            name = bnd.addEntry(this.entries, name, style)
            let cssFile = 'dist/' + name + '.css'
            styleSheets.push(
                `<link rel="stylesheet" 
                    href="${tmp.relLink(relPath, cssFile)}" />`)
        })
        return [scripts.join('\n'), styleSheets.join('\n')]
    }
    /**
     * ## Live Reloading
     * 
     * This script attached to the end of HTML pages handles live reloading.
     */
    private liveReload = /*html*/`
    <script>
      function reloadLink(root, path) {
        for (const link of root.querySelectorAll("link")) {
          const url = new URL(link.href)
          if (url.host == location.host && url.pathname == path) {
            const next = link.cloneNode()
            next.href = path + '?' + Math.random().toString(36).slice(2)
            next.onload = () => link.remove()
            link.parentNode.insertBefore(next, link.nextSibling)
            return
          }
        }
      }
      function reloadAllLinks(path) {
        reloadLink(document, path)
        let allElems = Array.from(document.querySelectorAll("*"))
        let customElems = allElems.filter(e => e.shadowRoot)
        for (let i = 0; i < customElems.length; ++i)
          reloadLink(customElems[i].shadowRoot, path)
      }
      function scriptLoaded(path) {
        for (const script of document.getElementsByTagName("script"))
          if (script.src) {
            const url = new URL(script.src)
            if (url.host == location.host && url.pathname == path)
              return true
          }
        return false
      }
      let ls = new EventSource('/litscript')
      ls.onmessage = e => {
        let updated = JSON.parse(e.data)
        for (let i = 0; i < updated.length; ++i) {
          let path = updated[i]
          if (path.endsWith(".js")) {
            if (scriptLoaded(path))
              return location.reload()
          }
          else if (path.endsWith(".html")) {
            if (path == location.pathname || 
              (path.endsWith("index.html") && 
                path.substring(0, path.length - 10) == location.pathname))
              return location.reload()
          }
          else reloadAllLinks(path)
        }
      }
      window.addEventListener("beforeunload", () => ls.close())
    </script>`
}