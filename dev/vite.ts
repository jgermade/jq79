import { readFile } from "node:fs/promises"
import { posix, relative } from "node:path"
import { preprocessCSS, transformWithEsbuild } from "vite"
import type { Plugin, ResolvedConfig } from "vite"
// by package name rather than ../src: this file's types are emitted with dev/
// as their root, and the generator is the runtime's own code - resolved through
// the package's exports (external in the build, aliased to src in the tests)
import {
  PRECOMPILED_ATTR, functionKey, precompile, precompiledScript, preloadSpecifiers, readComponent,
  type ParsedFile, type PrecompiledScript,
} from "jq79/precompile"

// Vite plugin: import .html single-file components as modules.
//
//   import { jq79 } from "jq79/vite"          // vite.config
//   import UserCard from "./UserCard.html"    // app code
//
// The imported value is a Component79 built from the file's source - the same
// thing `await Component79.fetch(url)` resolves to, but bundled at build time
// instead of fetched at runtime. The component source is inlined verbatim, so
// a file keeps working unchanged if it's ever served from public/ and loaded
// with fetch instead - with one deliberate exception, a block that says it is
// written in something else: <style lang="scss"> (or less/stylus/sass) is
// compiled to plain CSS here, and a TypeScript script - <script lang="ts">, or
// the same mark spelled <script type="text/typescript"> - to plain JS. Such a
// component only works through the bundler; loaded with fetch() it would reach
// the runtime uncompiled, which the runtime warns about.
//
// Only .html files imported from other modules are claimed; entry points
// (index.html) have no importer and imports carrying an explicit query
// (?raw, ?url) keep their built-in Vite meaning.

export interface Jq79PluginOptions {
  // which import specifiers are treated as components (default: any .html)
  include?: RegExp
  // resolved absolute paths to skip even when `include` matches
  exclude?: RegExp
  // run the app without eval, for a CSP with no 'unsafe-eval' - the value
  // Component79.safeEval() takes, and meaning the same thing
  // (RECORD/2026-09-23.no-unsafe-eval.md). Every component is precompiled, and
  // their functions ship as one script beside the bundle. `true`: those and
  // nothing else - whatever the build couldn't see is reported, never evaluated.
  // `{ nonce: true }`: whatever it couldn't see (a component built from a
  // string, an edit during HMR) is built as a <script> carrying the page's nonce
  safeEval?: boolean | { nonce?: boolean }
  // builds only: read each component here, in node, and ship what it parses to
  // (Component79.parsed), so the page doesn't parse it - wherever the strict
  // reader can show the browser would build the same tree; a file it can't
  // ships as source, as in dev (RECORD/2026-12-02.parsed-components-in-builds.md).
  // Default true
  preparse?: boolean
}

// claimed modules get this suffix so their id no longer ends in ".html" and
// Vite's own html handling (entries, asset pipeline) leaves them alone
const COMPONENT_QUERY = "?jq79"

// safeEval. Precompiled functions travel as a classic script, and not inside
// a module: they compile under `with`, which is a SyntaxError in strict code,
// and every module is strict. In a build it is one script for every component
// - jq79-precompiled-[hash].js, an asset beside the chunks - and the pages that
// need it preload it (RECORD/2026-11-04.one-precompiled-script.md); in dev each
// component has its own, which the server hands out (PRECOMPILED_PATH). Either
// way it pushes its functions onto the queue the runtime drains (see "safe
// eval" in src/jq79.ts).
//
// The component's module waits for it - a top-level await - before it builds
// anything, through a module every component module imports. That module
// evaluates once, so safe mode is turned on once per app, and a page with no
// nonce is reported once rather than once per component; and it loads each
// script once, however many modules ask - in a build they all ask for the
// same one, so the first await downloads it and the rest resolve at once. The
// <script> carries the page's nonce when there is one, so a CSP that works by
// nonce admits it; under `script-src 'self'` the URL is what admits it.
//
// Component79 is passed in rather than imported, so the module resolves
// nothing: a bare "jq79" from a virtual importer is the one resolution that
// would depend on how the app is laid out.
//
// A component built from a string *before* any .html module is imported runs
// in the default mode; such an app calls Component79.safeEval itself. The
// await needs a build target with top-level await in it - Vite 7 and later
// have one by default; on Vite 5 or 6, raise build.target to es2022
const SAFE_EVAL_ID = "virtual:jq79/safe-eval"
const RESOLVED_SAFE_EVAL_ID = `\0${SAFE_EVAL_ID}`
const safeEvalModule = (options: { nonce?: boolean; worker: false }) => `
let started = null
const loading = new Map()
const pageNonce = () => {
  for (const script of document.querySelectorAll("script[nonce]")) {
    const nonce = script.nonce || script.getAttribute("nonce")
    if (nonce) return nonce
  }
}
export const safeEval = (Component79, url) => {
  if (!started) started = Component79.safeEval(${JSON.stringify(options)}).catch(error => console.error(error))
  let loaded = loading.get(url)
  if (!loaded) {
    loaded = new Promise((resolve, reject) => {
      const script = document.createElement("script")
      const nonce = pageNonce()
      if (nonce) script.setAttribute("nonce", nonce)
      script.src = url
      script.onload = () => { script.remove(); resolve() }
      script.onerror = () => {
        script.remove()
        reject(new Error("jq79: the precompiled functions at " + url + " did not load, and safeEval can't render without them"))
      }
      document.head.append(script)
    })
    loading.set(url, loaded)
  }
  return loaded
}
`

// where the dev server hands out a component's precompiled script
const PRECOMPILED_PATH = "/@jq79/precompiled.js"

// a build's one precompiled script, named as an asset: assets/jq79-precompiled-[hash].js
const PRECOMPILED_ASSET = "jq79-precompiled.js"
// what a component's module passes for that script's URL in a build. The asset
// is emitted in buildEnd, once every component is known - Rolldown has no
// setAssetSource to fill it in later, and a module is loaded before the build
// knows the rest - so a module can't name it by reference when it's loaded;
// renderChunk writes the URL over this
const PRECOMPILED_URL_PLACEHOLDER = "__JQ79_PRECOMPILED_URL__"
const PRECOMPILED_URL_PLACEHOLDER_RE = /(["'`])__JQ79_PRECOMPILED_URL__\1/g

// the plugin's safeEval option, as what the modules pass the runtime: null
// for off, or Component79.safeEval's own options
const safeEvalOptions = (option: Jq79PluginOptions["safeEval"]): { nonce?: boolean } | null => {
  if (option === undefined || option === false) return null
  return typeof option === "object" && option !== null && option.nonce === true ? { nonce: true } : {}
}

// a scoped-form body: the runtime falls back to the `with` form when one
// doesn't compile, so only the `with` form's failure is worth a word
const SCOPED_BODY_RE = /^(?:let \$t;| return \()/

// one precompiled function, and whether it parses
type CheckedFunction = [params: string[], body: string, parses: boolean, script?: PrecompiledScript]

// a component's precompiled functions, each compiled here first - node can,
// where the page may not - so a script holds only functions that parse; one
// that doesn't ships as null, and the build says so, once, with its file
const componentFunctions = (source: string, warn: (message: string) => void): CheckedFunction[] =>
  precompile(source).map(([params, body, script]) => {
    try {
      new Function(...params, body)
      return [params, body, true, script]
    } catch (error) {
      if (!SCOPED_BODY_RE.test(body)) warn(`${(error as Error).message}, in: ${body.length > 120 ? `${body.slice(0, 120)}…` : body}`)
      return [params, body, false]
    }
  })

// the classic script that registers functions (precompiledScript, in
// jq79/precompile): one component's in dev, every component's in a build. One
// push, each function once - the runtime keys them by (params, body), so
// `{{ name }}` written in ten components is one function, and a second entry
// would only replace the first with itself
const registeringScript = (functions: CheckedFunction[]): string => {
  const unique = new Map<string, CheckedFunction>()
  for (const fn of functions) {
    const key = JSON.stringify([fn[0], fn[1]])
    if (!unique.has(key)) unique.set(key, fn)
  }
  return precompiledScript(
    [...unique.values()].map(([params, body, , script]) => [params, body, script]),
    (params, body) => unique.get(JSON.stringify([params, body]))?.[2] ?? false
  )
}

// a build's component without the text of its scripts: their functions are in
// the precompiled script, so each one keeps only the key of its own
// (RECORD/2026-12-25.smaller-precompiled.md). The text stays where something
// still reads it: it doesn't parse, it imports something the runtime loads and
// preloads, or it is there twice and is not the same function both times
const withoutScripts = (source: string, functions: CheckedFunction[], include: RegExp): string => {
  const bundled = new Set(hoistableImports(source, include))
  const keys = new Map<string, string | null>()
  for (const [params, body, parses, script] of functions) {
    if (!script) continue
    const stays = !parses || preloadSpecifiers(script.content).some(({ spec, kind }) => kind !== "component" || !bundled.has(spec))
    keys.set(script.content, stays || keys.has(script.content) ? null : functionKey(params, body))
  }
  return source.replace(SCRIPT_BLOCK_RE, (block, attrs: string, content: string) => {
    const key = keys.get(content)
    return key ? `<script${attrs} ${PRECOMPILED_ATTR}="${key}"></script>` : block
  })
}

// only whitespace: a minifier that renames or drops what looks unused breaks
// code that runs under `with ($scope)`, where any name may be the component's
const withoutWhitespace = async (script: string): Promise<string> => {
  type Minify = (file: string, code: string, options: unknown) => Promise<{ code: string; errors: unknown[] }>
  const vite = (await import("vite")) as unknown as { minify?: Minify }
  if (!vite.minify) return (await transformWithEsbuild(script, PRECOMPILED_ASSET, { minifyWhitespace: true, sourcemap: false })).code
  const { code, errors } = await vite.minify(PRECOMPILED_ASSET, script, { module: false, mangle: false, compress: false })
  return errors.length > 0 ? script : code
}

type BundleFile = { type: string; fileName: string; moduleIds?: string[]; imports?: string[] }

// whether a page's entry chunk waits for the precompiled script as it loads:
// it, or a chunk it imports statically, holds a component module. A component
// behind import() asks for the script when it is imported, and a preload the
// page doesn't use straight away only earns a warning in the console
const reachesComponent = (entry: BundleFile, bundle: Record<string, BundleFile>): boolean => {
  const seen = new Set<string>()
  const visit = (chunk: BundleFile | undefined): boolean => {
    if (!chunk || chunk.type !== "chunk" || seen.has(chunk.fileName)) return false
    seen.add(chunk.fileName)
    return (chunk.moduleIds ?? []).some(id => id.endsWith(COMPONENT_QUERY)) || (chunk.imports ?? []).some(file => visit(bundle[file]))
  }
  return visit(entry)
}

// a <script src>, quote-aware, and not a data-src
const SCRIPT_SRC_RE = /<script\b(?:"[^"]*"|'[^']*'|[^>"'])*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi

// `file` as the page has to write it to get the URL a module asks for: the
// file relative to the module's chunk, against that chunk's own URL - which
// is what new URL(..., import.meta.url) resolves. The chunk's URL is read off
// the page, from the <script src> Vite wrote for it, so `base`, a relative
// base and renderBuiltUrl are already in it. Any of the bundle's chunks will
// do, because chunks import each other by relative path - and it has to be
// any: an entry that is nothing but imports gets no <script> of its own, only
// its imports do. null when no script on the page loads one of them: no
// preload is better than one at the wrong URL, which downloads twice
const precompiledHref = (html: string, bundle: Record<string, BundleFile>, file: string): string | null => {
  const chunks = Object.values(bundle).filter(out => out.type === "chunk").map(out => out.fileName)
  for (const match of html.matchAll(SCRIPT_SRC_RE)) {
    const src = (match[1] ?? match[2] ?? match[3]).replace(/[?#].*$/, "")
    const chunk = chunks.find(name => src === name || src.endsWith(`/${name}`))
    if (chunk === undefined) continue
    const path = posix.relative(posix.dirname(chunk), file)
    // a full URL, or a protocol-relative one
    if (/^(?:[a-z][a-z\d+.-]*:)?\/\//i.test(src)) {
      const scheme = src.startsWith("//") ? "https:" : ""
      return new URL(path, scheme + src).href.slice(scheme.length)
    }
    const href = posix.join(posix.dirname(src), path)
    return src.startsWith("/") || href.startsWith(".") ? href : `./${href}`
  }
  return null
}

// a <script> block with its attribute string, so `lang` can be read and the
// body replaced - the same shape as STYLE_BLOCK_RE below, quote-aware so a
// ">" inside an attribute value (`:setup="{ n = a > 1 }"`) doesn't end the tag
const SCRIPT_BLOCK_RE = /<script((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script\s*>/gi
// import("...") with a literal specifier, tried at word boundaries the
// scanner below reaches (which is what skips $__import and foo.import(...))
const IMPORT_CALL_RE = /import\s*\(\s*(["'])([^"'\n]+?)\1\s*\)/y
// static import statements (factory scripts): optional clause + literal
// specifier. The clause can't contain parens/quotes, so dynamic import()
// and import.meta never match
const STATIC_IMPORT_RE = /import\s*(?:[\w$\s,{}*]+?\s*from\s*)?(["'])([^"'\n]+)\1/y
// the opening of $importAll([...]), the plural of import(): its string
// entries are import()'s specifiers, one by one (importAllSpecifiers)
const IMPORT_ALL_RE = /\$importAll\s*\(\s*\[/y
// what may sit between the entries of that array (whitespace, comments), and
// an entry the bundle can answer: a string literal
const ARRAY_GAP_RE = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y
const ARRAY_ENTRY_RE = /(["'])([^"'\n]+?)\1/y

const skipString = (src: string, start: number): number => {
  const quote = src[start]
  let i = start + 1
  while (i < src.length) {
    if (src[i] === "\\") { i += 2; continue }
    if (src[i] === quote) return i + 1
    i++
  }
  return src.length
}

// the literal import specifiers in one script body. A scanner rather than a
// bare matchAll, because a specifier mentioned in a comment or a string is
// not an import: hoisting a commented-out `import("./old.html")` would pull
// dead files into the bundle - or break the build once the file is gone
// the literal entries of a $importAll([...]) whose "[" ends at `at`, and
// where the scan goes on from. A literal is hoisted until the first entry that
// isn't one: from there the array is the runtime's, as a computed import() is
const importAllSpecifiers = (script: string, at: number): { specs: string[]; end: number } => {
  const specs: string[] = []
  const gap = (i: number) => { ARRAY_GAP_RE.lastIndex = i; ARRAY_GAP_RE.exec(script); return ARRAY_GAP_RE.lastIndex }
  let i = gap(at)
  for (;;) {
    ARRAY_ENTRY_RE.lastIndex = i
    const entry = ARRAY_ENTRY_RE.exec(script)
    if (!entry) return { specs, end: i }
    const next = gap(ARRAY_ENTRY_RE.lastIndex)
    // a literal is an entry only when it's all of one: `"./a" + x` isn't
    if (script[next] !== "," && script[next] !== "]") return { specs, end: i }
    specs.push(entry[2])
    if (script[next] === "]") return { specs, end: next + 1 }
    i = gap(next + 1)
  }
}

const importSpecifiers = (script: string): string[] => {
  const specs: string[] = []
  let i = 0
  while (i < script.length) {
    const ch = script[i]
    if (ch === "'" || ch === '"' || ch === "`") { i = skipString(script, i); continue }
    if (ch === "/" && script[i + 1] === "/") {
      const end = script.indexOf("\n", i)
      i = end === -1 ? script.length : end + 1
      continue
    }
    if (ch === "/" && script[i + 1] === "*") {
      const end = script.indexOf("*/", i + 2)
      i = end === -1 ? script.length : end + 2
      continue
    }
    if (ch === "i" && (i === 0 || !/[\w$.]/.test(script[i - 1]))) {
      IMPORT_CALL_RE.lastIndex = i
      const call = IMPORT_CALL_RE.exec(script)
      if (call) { specs.push(call[2]); i = IMPORT_CALL_RE.lastIndex; continue }
      STATIC_IMPORT_RE.lastIndex = i
      const staticImport = STATIC_IMPORT_RE.exec(script)
      if (staticImport) { specs.push(staticImport[2]); i = STATIC_IMPORT_RE.lastIndex; continue }
    }
    // $importAll, not C79.importAll: the static one means the page, so it
    // stays the runtime's (the "." before it is what the guard skips)
    if (ch === "$" && (i === 0 || !/[\w$.]/.test(script[i - 1]))) {
      IMPORT_ALL_RE.lastIndex = i
      if (IMPORT_ALL_RE.exec(script)) {
        const { specs: entries, end } = importAllSpecifiers(script, IMPORT_ALL_RE.lastIndex)
        specs.push(...entries)
        i = end
        continue
      }
    }
    i++
  }
  return specs
}

const isHtmlUrl = (spec: string) => /\.html?([?#]|$)/.test(spec)
const isExternalUrl = (spec: string) => /^[a-z][a-z0-9+.-]*:/i.test(spec) || spec.startsWith("/")

// literal import specifiers in the component's script blocks - dynamic
// `import("...")` calls, the entries of `$importAll([...])` and static
// factory-script imports - that should
// resolve from the bundle instead of at runtime. Absolute paths and full
// URLs are left alone (they point at served files, e.g. public/), and so
// are .html specifiers the plugin wouldn't claim as components
const hoistableImports = (source: string, include: RegExp): string[] => {
  const specifiers = new Set<string>()
  for (const [, , script] of source.matchAll(SCRIPT_BLOCK_RE)) {
    for (const spec of importSpecifiers(script)) {
      if (isExternalUrl(spec)) continue
      if (isHtmlUrl(spec) && !include.test(spec)) continue // html left to runtime fetch
      specifiers.add(spec) // a claimed component, a source file or an npm package
    }
  }
  return [...specifiers]
}

// any start or end tag, quote-aware so a ">" inside an attribute value doesn't
// end it early
const TAG_RE = /<(\/?)([A-Za-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
const NAME_ATTR_RE = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/i
const COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9]*$/
const VOID_ELEMENTS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
])

// the components a file declares: its *top-level* <template name="…"> blocks,
// which the emitted module re-exports by name. Depth is tracked because only
// the top level declares - a <template> nested in the markup is a plain inert
// element the runtime leaves alone, and exporting it would name something that
// never exists. Script and style bodies are cut out first, so a "<" in JS or a
// selector can't be read as a tag
const declaredComponents = (source: string): string[] => {
  const markup = source.replace(SCRIPT_BLOCK_RE, "").replace(STYLE_BLOCK_RE, "")
  const names: string[] = []
  let depth = 0

  for (const [, closing, tag, attrs] of markup.matchAll(TAG_RE)) {
    if (closing) {
      depth = Math.max(0, depth - 1)
      continue
    }
    const selfClosing = /\/\s*$/.test(attrs) || VOID_ELEMENTS.has(tag.toLowerCase())
    if (depth === 0 && !selfClosing && tag.toLowerCase() === "template") {
      const declared = attrs.match(NAME_ATTR_RE)
      const name = declared?.[1] ?? declared?.[2]
      // the runtime warns about the ones this skips (nameless, not PascalCase)
      if (name && COMPONENT_NAME_RE.test(name)) names.push(name)
    }
    if (!selfClosing) depth++
  }
  return names
}

// a <style> block with its attribute string, so `lang` can be read and the
// content replaced. Attribute values are matched as quoted chunks so a ">"
// inside one doesn't end the tag early
const STYLE_BLOCK_RE = /<style((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/style\s*>/gi
// one attribute of a tag's attribute string: its name (lowercased, as the HTML
// parser reads it), its value (null for a bare `scoped`), and where it sits -
// `start` at the whitespace before it, so cutting [start, end) removes it cleanly
type AttrSpan = { name: string; value: string | null; start: number; end: number }

// a tag's attribute string read the way the HTML parser reads it: name, then an
// optional `=` and a double-quoted, single-quoted or bare value. A regex over the
// whole string can't do this - `\blang\s*=` also matches *inside* a value, and a
// prop with a default (`:setup="{ lang = 'en' }"`) then reads as the script's
// language, ahead of the real `lang="ts"`
const readAttrs = (attrs: string): AttrSpan[] => {
  const spans: AttrSpan[] = []
  const space = /[\s/]/
  let i = 0
  while (i < attrs.length) {
    const start = i
    while (i < attrs.length && space.test(attrs[i])) i++
    const nameStart = i
    while (i < attrs.length && !/[\s/=>]/.test(attrs[i])) i++
    if (i === nameStart) {
      if (i >= attrs.length) break
      i++ // a stray `=` or `>`: skip it
      continue
    }
    const name = attrs.slice(nameStart, i).toLowerCase()
    let j = i
    while (j < attrs.length && /\s/.test(attrs[j])) j++
    let value: string | null = null
    if (attrs[j] === "=") {
      j++
      while (j < attrs.length && /\s/.test(attrs[j])) j++
      const quote = attrs[j]
      if (quote === '"' || quote === "'") {
        const close = attrs.indexOf(quote, j + 1)
        const end = close === -1 ? attrs.length : close
        value = attrs.slice(j + 1, end)
        i = close === -1 ? end : end + 1
      } else {
        const valueStart = j
        while (j < attrs.length && !/[\s>]/.test(attrs[j])) j++
        value = attrs.slice(valueStart, j)
        i = j
      }
    }
    spans.push({ name, value, start, end: i })
  }
  return spans
}

const findAttr = (attrs: string, name: string): AttrSpan | undefined =>
  readAttrs(attrs).find(a => a.name === name)

// the attribute string without one attribute (and the whitespace before it)
const dropAttr = (attrs: string, span: AttrSpan): string => attrs.slice(0, span.start) + attrs.slice(span.end)

// compiles <style lang="scss|less|styl|sass"> blocks to plain CSS with Vite's
// own preprocessing (the same call @vitejs/plugin-vue makes), so the runtime
// only ever sees CSS. The preprocessor picks its parser from the extension,
// and resolving relative @use/@import against a filename in the component's
// own directory is what makes `@use "./vars"` work. Files the preprocessor
// pulls in are registered as watch deps, so editing a partial re-runs HMR for
// every component that uses it. `lang` is dropped from the emitted tag: what
// the runtime parses is a plain <style> (with `scoped` and the rest intact)
const compileStyleBlocks = async (
  source: string,
  file: string,
  config: ResolvedConfig,
  addWatchFile: (id: string) => void
): Promise<string> => {
  const blocks = [...source.matchAll(STYLE_BLOCK_RE)]
  const compiled = await Promise.all(
    blocks.map(async ([, attrs, content]) => {
      const lang = findAttr(attrs, "lang")
      if (!lang?.value) return null
      const result = await preprocessCSS(content, `${file}.${lang.value}`, config)
      result.deps?.forEach(addWatchFile)
      return { attrs: dropAttr(attrs, lang).trimEnd(), css: result.code }
    })
  )

  let out = ""
  let last = 0
  blocks.forEach((block, i) => {
    const done = compiled[i]
    if (!done) return
    out += source.slice(last, block.index) + `<style${done.attrs}>${done.css}</style>`
    last = block.index + block[0].length
  })
  return out + source.slice(last)
}

// languages a <script lang> is compiled from. Anything else is left as written
// for the runtime to warn about, rather than guessed at
const TS_LANGS = new Set(["ts", "typescript"])
// the other spelling of the same mark. A component is a plain .html file, not
// an SFC, so nothing in an editor knows what `lang` means there, and each mark
// gets half of one: VS Code's HTML language service checks a `type` of
// text/typescript as TypeScript (and `lang="ts"` as JavaScript), while its
// grammar colors that `type` not at all (and `lang="ts"` as JavaScript). See
// docs/vite-plugin.md#which-mark-in-vs-code. The `x-` forms are the historical
// spelling of the same two media types
const TS_TYPE_RE = /^(?:text|application)\/(?:x-)?typescript$/

// what marks a script block as TypeScript, given back as the attribute to drop
// from the emitted tag - the block is compiled to JS, so the mark goes with the
// types whichever one carried it. A `lang` answers on its own: `lang="coffee"`
// is a language this plugin doesn't compile, and reading `type` past it would
// compile a block the author said was something else
const typescriptAttr = (attrs: string): AttrSpan | null => {
  const lang = findAttr(attrs, "lang")
  if (lang?.value != null) return TS_LANGS.has(lang.value.trim().toLowerCase()) ? lang : null
  const type = findAttr(attrs, "type")
  return type?.value != null && TS_TYPE_RE.test(type.value.trim().toLowerCase()) ? type : null
}

type ViteTransform = (code: string, id: string, options?: unknown) => Promise<{ code: string }>

// what strips the types: vite's own transform, so the plugin carries no
// compiler of its own. *Which* transform is a version question, and neither
// answer covers the peer range (vite >= 5) alone - transformWithOxc is the one
// vite is moving to but only exists from vite 7, while transformWithEsbuild is
// deprecated under vite 8 and throws there unless esbuild is installed
// separately. So it is looked up at call time: oxc where it exists, esbuild on
// the older versions that ship it.
//
// Both drop unused value imports by default, because a TS transform can't tell
// a type-only import from an unused one. That would be silent damage here: a
// factory script's `import Row from "./row.html"` would vanish, taking with it
// the specifier hoistableImports needs to pull the child into the bundle. The
// flags below are what keep it - only `import type` is erased
const stripTypes = async (ts: string, file: string): Promise<string> => {
  const vite = (await import("vite")) as unknown as { transformWithOxc?: ViteTransform }
  const { code } = vite.transformWithOxc
    ? await vite.transformWithOxc(ts, file, { lang: "ts", typescript: { onlyRemoveTypeImports: true } })
    : await transformWithEsbuild(ts, file, {
      loader: "ts",
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    })
  // a script whose only imports were `import type` comes back marked as a
  // module. `export {}` exports nothing, and it is a SyntaxError inside the
  // Function body the runtime compiles a script into
  return code.replace(/^[ \t]*export\s*\{\s*\}\s*;?[ \t]*$/m, "")
}

// the arrow body the signature is wrapped in, so the parameter list can be
// found again in the output without matching brackets
const SIGNATURE_MARKER = "__jq79_signature__"

// a component's props signature lives in the `:setup` *attribute*, not in the
// script body, so the body's transform never sees it - and the TypeScript mark
// has to mean the same thing on both halves of the block, or a typed signature
// either survives into a component the plugin just promised was JS or, for
// `_: Props`, stops reading as a signature at all.
//
// It goes through the same transform as everything else, wrapped as a
// parameter list, rather than being cut with a scanner of its own: the
// annotation can sit on the pattern (`{ a }: Props`), on the permissive `_`, or
// inside a default (`{ step = 1 as number }`, which the runtime would evaluate
// and silently drop), and telling those apart is a parser's job. Both transforms
// hand back `(<params>) => <marker>` on one line, parens intact
const stripSignatureTypes = async (value: string, file: string): Promise<string> => {
  const compiled = await stripTypes(`(${value}) => ${SIGNATURE_MARKER}`, file)
  const marker = compiled.indexOf(SIGNATURE_MARKER)
  if (marker === -1) return value // not the shape expected: leave it as written
  const head = compiled.slice(0, marker).trimEnd()
  const params = (head.endsWith("=>") ? head.slice(0, -2) : head).trim()
  return params.startsWith("(") && params.endsWith(")") ? params.slice(1, -1).trim() : params
}

// the signature back into a double-quoted attribute. Only `"` needs escaping:
// the transforms normalize string literals to double quotes, so a default the
// author wrote as `'x'` comes back as `"x"` and would end the attribute early.
// `&` is deliberately left alone - `&&` in a default is not an entity and
// survives the parse, while escaping it would double-encode a source that
// already wrote `&quot;`
const quoteAttrValue = (value: string) => value.replace(/"/g, "&quot;")

// compiles TypeScript script blocks to plain JS, so the runtime only ever sees
// JS - the same deal <style lang="scss"> gets, for a sharper reason. The setup
// scanner is not a parser: `let count: number = 0` reaching it is not a syntax
// error but a labeled statement that assigns to `number`, so it runs and leaves
// `count` undeclared. Whichever attribute marked the block (`lang="ts"` or
// `type="text/typescript"`) is dropped from the emitted tag and every other one
// (`:setup`, `:mounted`) is left as written.
//
// This runs before hoistableImports reads the source, so an `import type`
// specifier is already gone by the time the plugin decides what to bundle
const compileScriptBlocks = async (source: string, file: string): Promise<string> => {
  const blocks = [...source.matchAll(SCRIPT_BLOCK_RE)]
  const compiled = await Promise.all(
    blocks.map(async ([, attrs, content]) => {
      const marker = typescriptAttr(attrs)
      if (!marker) return null

      let rest = dropAttr(attrs, marker).trimEnd()
      // the `:setup` attribute, when it carries a value (a bare `:setup` is the
      // closed signature and can't be typed)
      const setup = findAttr(rest, ":setup")
      if (setup?.value != null) {
        const signature = await stripSignatureTypes(setup.value, `${file}.signature.ts`)
        const before = rest.slice(setup.start, setup.end).match(/^\s*/)![0]
        rest = rest.slice(0, setup.start) + `${before}:setup="${quoteAttrValue(signature)}"` + rest.slice(setup.end)
      }

      return { attrs: rest, js: await stripTypes(content, `${file}.ts`) }
    })
  )

  let out = ""
  let last = 0
  blocks.forEach((block, i) => {
    const done = compiled[i]
    if (!done) return
    out += source.slice(last, block.index) + `<script${done.attrs}>${done.js}</script>`
    last = block.index + block[0].length
  })
  return out + source.slice(last)
}

// the emitted module. Literal import("...") specifiers found in the
// component's scripts become real module imports, handed to Component79 as a
// resolution map: at runtime $__import checks the map before falling back to
// fetch, so bundled components ship with their imports and nothing changes
// for unbundled ones. Claimed components import as their default (a
// Component79, matching what runtime fetch resolves to); everything else as
// a namespace (matching native import()).
//
// A file's <template name="…"> components are re-exported by name, so the
// module shape is the one the file already has: default plus named. They read
// off the instance, which is where the runtime hangs them - so in dev they are
// bound to the *first* evaluation's definitions and a module that imports one
// by name keeps the pre-edit child until the page reloads. The file's own
// component patches in place, and its rendered children come from the reparse,
// so this only shows in a component imported by name from another file.
//
// In dev, `hot.data` carries the exported instance across updates: importers
// hold a reference to the *first* module evaluation's instance, so later
// evaluations patch that same instance in place instead of exporting a new one
// nobody sees. The patching itself is the runtime's `hotReplace` - the same
// swap the jq79/dev server drives, from the one place that can reach a
// component's markers. An instance only used as a definition has nothing to
// re-render (nested clones can't be reached from this module), so it falls
// back to a full reload.
// `precompiled` is the precompiled script's URL, as a JS expression - present
// only in safeEval mode
//
// `parsed` is the file as the strict reader parsed it - a build only. Then the
// module carries that instead of the source and builds the component with
// Component79.parsed, and has no hot branch: a build has no HMR, and the source
// would only ride along unread
const componentModule = (source: string, include: RegExp, filename: string, precompiled?: string, parsed?: ParsedFile | null, hoisted = hoistableImports(source, include)): string => {
  const imports = hoisted
    .map((spec, i) =>
      include.test(spec)
        ? `import __jq79_${i} from ${JSON.stringify(spec)}`
        : `import * as __jq79_${i} from ${JSON.stringify(spec)}`
    )
    .join("\n")
  const modulesMap = `{ ${hoisted.map((spec, i) => `${JSON.stringify(spec)}: __jq79_${i}`).join(", ")} }`

  // without safeEval, the module is exactly what it always was
  const safeEvalImport = precompiled ? `\nimport { safeEval } from "${SAFE_EVAL_ID}"` : ""
  const safeEvalCall = precompiled ? `\nawait safeEval(Component79, ${precompiled})` : ""

  const named = declaredComponents(source).map(name => `export const ${name} = component.${name}`).join("\n")

  if (parsed) {
    return `
import { Component79 } from "jq79"${safeEvalImport}
${imports}${safeEvalCall}

const component = Component79.parsed(${JSON.stringify(parsed)}, { modules: ${modulesMap}, filename: ${JSON.stringify(filename)} })

export default component
${named}
`
  }

  return `
import { Component79 } from "jq79"${safeEvalImport}
${imports}${safeEvalCall}

const src = ${JSON.stringify(source)}
const modules = ${modulesMap}
const filename = ${JSON.stringify(filename)}

let component

if (import.meta.hot && import.meta.hot.data.component) {
  const prior = import.meta.hot.data.component
  prior.modules = modules
  prior.filename = filename
  // re-renders it where it stands, keeping its data. false means it was never
  // rendered - a definition used only as a nested component - and a reload is
  // the only way to reach the clones made from it
  if (!prior.hotReplace(src) && !prior.data) import.meta.hot.invalidate()
  component = prior
} else {
  component = new Component79(src, { modules, filename })
}

if (import.meta.hot) {
  import.meta.hot.data.component = component
  import.meta.hot.accept()
}

export default component
${named}
`
}

// the strict reading of a component, or null - with nothing to warn about: a
// file it can't read is simply parsed on the page, as it always was
const parsedFile = (source: string): ParsedFile | null => {
  const read = readComponent(source)
  return "file" in read ? read.file : null
}

export function jq79(options: Jq79PluginOptions = {}): Plugin {
  const include = options.include ?? /\.html$/
  const { exclude } = options
  const safeEval = safeEvalOptions(options.safeEval)
  const preparse = options.preparse ?? true
  // dev only: each component's precompiled script, by the id its module asks
  // for - so the server hands out what the plugin compiled and nothing else
  const devScripts = new Map<string, string>()
  const devIds = new Map<string, number>()
  // build only: each component's functions, by file, for the one script
  // buildEnd emits - its reference, and the file name renderChunk resolves it to
  const buildFunctions = new Map<string, CheckedFunction[]>()
  let precompiledRef: string | undefined
  let precompiledFile: string | undefined

  let config: ResolvedConfig | null = null

  return {
    name: "jq79",
    enforce: "pre",

    configResolved(resolved) {
      config = resolved
    },

    configureServer(server) {
      if (!safeEval) return
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost")
        if (!url.pathname.endsWith(PRECOMPILED_PATH)) return next()
        const script = devScripts.get(url.searchParams.get("id") ?? "")
        if (script === undefined) return next()
        res.setHeader("Content-Type", "text/javascript")
        res.setHeader("Cache-Control", "no-cache")
        res.end(script)
      })
    },

    async resolveId(source, importer) {
      if (source === SAFE_EVAL_ID) return RESOLVED_SAFE_EVAL_ID
      if (!importer) return null // entry points are never components
      if (source.includes("?")) return null // ?raw, ?url, ... keep their meaning
      if (!include.test(source)) return null

      const resolved = await this.resolve(source, importer, { skipSelf: true })
      if (!resolved || resolved.external) return null
      if (exclude?.test(resolved.id)) return null
      return resolved.id + COMPONENT_QUERY
    },

    async load(id) {
      // a Vite page's functions come from the build, so it never registers the worker
      if (id === RESOLVED_SAFE_EVAL_ID) return safeEvalModule({ ...safeEval, worker: false })
      if (!id.endsWith(COMPONENT_QUERY)) return null
      const file = id.slice(0, -COMPONENT_QUERY.length)

      let source = await readFile(file, "utf8")
      source = await compileScriptBlocks(source, file)
      if (config) source = await compileStyleBlocks(source, file, config, dep => this.addWatchFile(dep))

      // the runtime names the component's setup scripts after this, so devtools
      // shows a path the user recognizes instead of an anonymous VM script
      const filename = config ? relative(config.root, file) : file

      // a build ships the file parsed, where the strict reader can read it
      // exactly; anything it can't ships as source, the way dev always does
      if (!safeEval) {
        const parsed = preparse && config?.command === "build" ? parsedFile(source) : null
        return { code: componentModule(source, include, filename, undefined, parsed), map: null }
      }

      // the component's functions, compiled after its TypeScript and styles are:
      // the runtime compiles what reaches it, and this is what reaches it
      const functions = componentFunctions(source, message => this.warn(`jq79: ${filename}: ${message}`))
      let url: string
      if (config?.command === "serve") {
        let devId = devIds.get(file)
        if (devId === undefined) devIds.set(file, devId = devIds.size)
        devScripts.set(String(devId), registeringScript(functions))
        // versioned, so an edit loads the new functions rather than a cached copy
        url = JSON.stringify(`${config.base}${PRECOMPILED_PATH.slice(1)}?id=${devId}&v=${Date.now()}`)
      } else {
        buildFunctions.set(file, functions)
        url = JSON.stringify(PRECOMPILED_URL_PLACEHOLDER)
        const shipped = withoutScripts(source, functions, include)
        const parsed = preparse ? parsedFile(shipped) : null
        return { code: componentModule(shipped, include, filename, url, parsed, hoistableImports(source, include)), map: null }
      }
      return { code: componentModule(source, include, filename, url), map: null }
    },

    buildStart() {
      precompiledRef = undefined
      precompiledFile = undefined
    },

    // the build's one precompiled script, from every component still in the
    // module graph. What earlier builds recorded is kept and pruned rather than
    // cleared in buildStart, so a watch rebuild that doesn't load a module again
    // keeps its functions. Sorted by file, so the same sources make the same
    // bytes, and the same hash
    async buildEnd(error) {
      if (!safeEval || error || config?.command === "serve") return
      const inGraph = new Set<string>()
      for (const id of this.getModuleIds()) if (id.endsWith(COMPONENT_QUERY)) inGraph.add(id.slice(0, -COMPONENT_QUERY.length))
      for (const file of buildFunctions.keys()) if (!inGraph.has(file)) buildFunctions.delete(file)
      if (buildFunctions.size === 0) return
      const functions = [...buildFunctions.keys()].sort().flatMap(file => buildFunctions.get(file)!)
      const script = registeringScript(functions)
      precompiledRef = this.emitFile({
        type: "asset", name: PRECOMPILED_ASSET,
        source: config?.build?.minify ? await withoutWhitespace(script) : script,
      })
    },

    // the placeholder, as what import.meta.ROLLUP_FILE_URL_<ref> renders to:
    // the asset's path relative to the chunk, against the chunk's own URL - so
    // `base` doesn't matter. Before minification, and part of the chunk's hash.
    // The source map is left as it is: the placeholder sits on a line of its
    // own with only `)` after it
    renderChunk(code, chunk) {
      if (precompiledRef === undefined || !code.includes(PRECOMPILED_URL_PLACEHOLDER)) return null
      precompiledFile = this.getFileName(precompiledRef)
      const path = JSON.stringify(posix.relative(posix.dirname(chunk.fileName), precompiledFile))
      return { code: code.replace(PRECOMPILED_URL_PLACEHOLDER_RE, () => `new URL(${path}, import.meta.url).href`), map: null }
    },

    // a page that waits for the script asks for it as it parses, rather than
    // once its entry has loaded and run. Same URL as the module's
    // (precompiledHref), and no crossorigin, as the <script> has none: a
    // preload is only reused by a request that matches it. Vite's html.cspNonce
    // stamps it with the nonce, after this hook - without it,
    // `script-src 'nonce-…'` refuses a preload. Build only: dev has one script
    // per component, versioned per edit. Vite writes the page's <script> tags
    // before it runs this hook, in every version the plugin supports
    transformIndexHtml(html, ctx) {
      if (!safeEval || !precompiledFile || !ctx.bundle || !ctx.chunk) return
      const bundle = ctx.bundle as Record<string, BundleFile>
      if (!reachesComponent(ctx.chunk as BundleFile, bundle)) return
      const href = precompiledHref(html, bundle, precompiledFile)
      if (href === null) return
      return [{ tag: "link", attrs: { rel: "preload", as: "script", href }, injectTo: "head" }]
    },
  }
}

export default jq79
