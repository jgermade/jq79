
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { join, posix, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, it, expect, vi, afterEach } from "vitest"
import { build, createLogger } from "vite"
import { jq79 } from "../dev/vite"
import { Component79 } from "../src/jq79"
import { functionKey, precompile } from "../src/precompile"

// vitest runs from the repo root
const fixture = (name: string) => resolve("tests/fixtures", name)

// These tests write a built bundle to disk and import it back, so the path has
// to be one per process: two vitest processes on one checkout - a watch run
// beside a one-off, or a suite run under stress - would overwrite each other's
// file while the other was importing it, and a truncated read surfaces as
// `Cannot read properties of undefined` on whatever the bundle should export
const BUNDLE_DIR = resolve("node_modules/.cache/jq79-tests", String(process.pid))
const runtimePath = resolve("src/jq79.ts")

// calls a hook with a minimal rollup context that resolves to the given id
const resolveId = (plugin: any, source: string, importer?: string, resolvedTo = "/abs/Card.html") =>
  plugin.resolveId.call(
    { resolve: async () => ({ id: resolvedTo, external: false }) },
    source,
    importer
  )

describe("jq79 vite plugin", () => {
  const plugin: any = jq79()

  describe("resolveId", () => {
    it("claims .html imports coming from a module", async () => {
      expect(await resolveId(plugin, "./Card.html", "/abs/main.js")).toBe("/abs/Card.html?jq79")
    })

    it("ignores entry points (no importer)", async () => {
      expect(await resolveId(plugin, "/abs/index.html", undefined)).toBe(null)
    })

    it("leaves explicit queries like ?raw and ?url alone", async () => {
      expect(await resolveId(plugin, "./Card.html?raw", "/abs/main.js")).toBe(null)
      expect(await resolveId(plugin, "./Card.html?url", "/abs/main.js")).toBe(null)
    })

    it("ignores non-matching specifiers", async () => {
      expect(await resolveId(plugin, "./data.json", "/abs/main.js")).toBe(null)
    })

    it("respects a custom include", async () => {
      const custom: any = jq79({ include: /\.c79\.html$/ })
      expect(await resolveId(custom, "./Card.html", "/abs/main.js")).toBe(null)
      expect(await resolveId(custom, "./Card.c79.html", "/abs/main.js", "/abs/Card.c79.html"))
        .toBe("/abs/Card.c79.html?jq79")
    })

    it("respects exclude against the resolved path", async () => {
      const custom: any = jq79({ exclude: /\/vendor\// })
      expect(await resolveId(custom, "./Card.html", "/abs/main.js", "/abs/vendor/Card.html")).toBe(null)
    })

    it("leaves unresolvable and external specifiers to vite", async () => {
      const unresolved = await plugin.resolveId.call(
        { resolve: async () => null },
        "./Missing.html",
        "/abs/main.js"
      )
      expect(unresolved).toBe(null)

      const external = await plugin.resolveId.call(
        { resolve: async () => ({ id: "https://cdn.dev/Card.html", external: true }) },
        "https://cdn.dev/Card.html",
        "/abs/main.js"
      )
      expect(external).toBe(null)
    })
  })

  describe("load", () => {
    it("ignores ids without the component query", async () => {
      expect(await plugin.load.call({}, "/abs/Card.html")).toBe(null)
    })

    it("inlines the file source into a Component79 module", async () => {
      const file = fixture("user-card.html")
      const source = await readFile(file, "utf8")
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain('import { Component79 } from "jq79"')
      expect(code).toContain(JSON.stringify(source))
      expect(code).toContain("export default component")
    })

    it("names the component after its path, so its scripts are findable in devtools", async () => {
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        root: resolve("tests"),
        plugins: [jq79()],
        resolve: { alias: { jq79: runtimePath } },
        build: {
          write: false,
          minify: false,
          lib: { entry: fixture("app.js"), formats: ["es"], fileName: "app" },
        },
      })
      const { code } = (Array.isArray(result) ? result[0] : result).output[0]

      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const bundlePath = join(dir, "named-app.mjs")
      await writeFile(bundlePath, code)
      const { UserCard } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)

      // relative to the vite root, not an absolute path from the build machine
      expect(UserCard.filename).toBe("fixtures/user-card.html")
    })

    it("hoists literal import() specifiers into real imports", async () => {
      const file = fixture("parent.html")
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain('import __jq79_0 from "./user-card.html"')
      expect(code).toContain('"./user-card.html": __jq79_0')
      // absolute paths stay runtime-fetched (they point at served files)
      expect(code).not.toContain("/cards/remote.html\": ")
    })

    it("hoists static imports from factory scripts", async () => {
      const file = fixture("factory-card.html")
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain('import __jq79_0 from "./user-card.html"')
      expect(code).toContain('"./user-card.html": __jq79_0')
    })

    it("hoists non-html imports as namespaces, skips URLs and dynamic specifiers", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "imports.html")
      await writeFile(file, `
        <script :setup>
          const utils = await import("./utils.js")
          const pkg = await import("some-pkg")
          const remote = await import("https://esm.sh/other")
          const dynamic = await import(\`./cards/\${name}.html\`)
        </script>
        <p>{{ x }}</p>
      `)
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain('import * as __jq79_0 from "./utils.js"')
      expect(code).toContain('import * as __jq79_1 from "some-pkg"')
      // URLs and non-literal specifiers stay runtime-resolved: only the two
      // hoistable ones become real imports / map entries
      expect(code).not.toContain("__jq79_2")
      expect(code).not.toContain('from "https://esm.sh/other"')
    })

    it("hoists the literal entries of $importAll([...]), and not C79.importAll's", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "import-all.html")
      await writeFile(file, `
        <script :setup>
          const [Card, utils] = await $importAll([
            "./user-card.html", // the component
            /* a module */ './utils.js',
          ])
          const [Page] = await C79.importAll(["./page-relative.html"])
          const [Tail, dynamic, After] = await $importAll(["./tail.js" + x, other, "./after.js"])
        </script>
        <p>{{ x }}</p>
      `)
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain('import __jq79_0 from "./user-card.html"')
      expect(code).toContain('import * as __jq79_1 from "./utils.js"')
      // the static one resolves against the page, so the bundle can't answer
      // it; and an array is the bundle's only up to its first non-literal
      expect(code).not.toContain("__jq79_2")
      expect(code).not.toContain('from "./page-relative.html"')
      expect(code).not.toContain('from "./tail.js"')
      expect(code).not.toContain('from "./after.js"')
    })

    it("does not hoist specifiers sitting in comments or strings", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "commented.html")
      await writeFile(file, `
        <script :setup>
          // const Old = await import("./gone.html")
          /* import legacy from "./also-gone.js" */
          const label = 'see import("./not-code.html") for details'
          const Card = await import("./user-card.html")
        </script>
        <p>{{ x }}</p>
      `)
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      // only the real import is hoisted; the commented-out and quoted ones
      // must not become bundle imports (a missing file would break the build)
      expect(code).toContain('import __jq79_0 from "./user-card.html"')
      expect(code).not.toContain("__jq79_1")
      expect(code).not.toContain('from "./gone.html"')
      expect(code).not.toContain('from "./also-gone.js"')
      expect(code).not.toContain('from "./not-code.html"')
    })

    it("leaves html imports the include does not claim to runtime fetch", async () => {
      const custom: any = jq79({ include: /\.c79\.html$/ })
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "unclaimed.html")
      await writeFile(file, `
        <script :setup>
          const Claimed = await import("./Card.c79.html")
          const Plain = await import("./Plain.html")
        </script>
        <p>{{ x }}</p>
      `)
      const { code } = await custom.load.call({}, `${file}?jq79`)

      expect(code).toContain('import __jq79_0 from "./Card.c79.html"')
      // .html the plugin wouldn't claim stays out of the map: Component79.fetch handles it
      expect(code).not.toContain('from "./Plain.html"')
      expect(code).not.toContain('"./Plain.html": __jq79')
    })

    it("strips the types out of <script lang=\"ts\"> and drops the lang", async () => {
      const file = fixture("ts-card.html")
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      // the tag the runtime parses is a plain setup script: `lang` is gone,
      // every other attribute survives (the signature keeps its own section
      // below)
      expect(code).toContain("<script :setup=")
      expect(code).not.toContain("lang=")

      // no TypeScript survives into the inlined source
      expect(code).not.toContain("interface Label")
      expect(code).not.toContain("import type")
      expect(code).not.toContain(": number")
      expect(code).not.toContain("as Label")

      // and what the runtime scanner needs did survive
      expect(code).toContain("let count = 2")
      expect(code).toContain("$: shown =")
    })

    it("keeps a value import hoistable and leaves `import type` out of the bundle", async () => {
      const file = fixture("ts-factory-card.html")
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      // this fixture carries the other spelling of the mark
      // (`type="text/typescript"`), so both go through a real build below

      // erasing `import type` is the point - hoisting it would pull a
      // types-only module into the bundle
      expect(code).not.toContain("./ts-types")
      // the value import is still there for hoistableImports to find. Both
      // transforms drop unused value imports unless told not to, and a
      // component silently losing its child is exactly what that looks like
      expect(code).toContain('import __jq79_0 from "./user-card.html"')
      expect(code).toContain('"./user-card.html": __jq79_0')
    })

    it("strips the types out of the :setup signature too, and re-quotes it", async () => {
      const file = fixture("ts-card.html")
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      // the signature lives in the attribute, which the body's transform never
      // sees - so `lang` has to reach it separately or TypeScript survives into
      // a component the plugin just promised was JS
      expect(code).not.toContain(": Props")
      expect(code).not.toContain("as number")
      // the pattern itself is intact, defaults included. The transforms
      // normalize 'Ada' to "Ada", which would end the attribute early
      expect(code).toContain(':setup=\\"{ label = &quot;Ada&quot;, step = 1 }\\"')
    })

    it("strips the annotation off the permissive `_` signature", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "open-signature.html")
      await writeFile(file, `<script :setup="_: Props" lang="ts">let n: number = 1</script><p>{{ n }}</p>`)
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      // `_` is the opt-out the runtime recognises by value: annotated, it stops
      // reading as one and warns instead of staying open
      expect(code).toContain(':setup=\\"_\\"')
    })

    it("leaves the signature of a block without a lang untouched", async () => {
      const file = fixture("user-card.html")
      const source = await readFile(file, "utf8")
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain(JSON.stringify(source)) // byte-for-byte, as before
    })

    it("takes `type=\"text/typescript\"` as the same mark, and drops the type", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "typed-by-type.html")
      await writeFile(
        file,
        `<script :setup="{ step = 1 }: Props" type="text/typescript">let count: number = 2 * step</script><p>{{ count }}</p>`
      )
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      // `type` is the mark an IDE reads in a plain .html file, where `lang`
      // means nothing to it - so the plugin takes either, and drops whichever
      // one it found: what it emits is JS
      expect(code).not.toContain("type=")
      expect(code).toContain("let count = 2 * step")
      expect(code).toContain(':setup=\\"{ step = 1 }\\"')
    })

    it("leaves a script `type` that isn't TypeScript alone", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "module-type.html")
      const source = `<script type="module">export default () => ({ n: 1 })</script><p>{{ n }}</p>`
      await writeFile(file, source)
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      // `type="module"` is real HTML with real meaning, and not this plugin's
      expect(code).toContain(JSON.stringify(source)) // byte-for-byte
    })

    it("reads `lang` from the attributes, not from inside another attribute's value", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "lang-prop.html")
      // a prop called `lang` with a default: `lang = 'en'` sits inside the
      // :setup value, before the real lang="ts"
      await writeFile(
        file,
        `<script :setup="{ lang = 'en', type = 'x' }" lang="ts">let n: number = 1</script><p>{{ n }}</p>`
      )
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain("let n = 1") // compiled
      expect(code).not.toContain('lang=\\"ts\\"') // the mark is dropped...
      // ...and only the mark: the signature keeps its own `lang` and `type`
      expect(code).toContain(':setup=\\"{ lang = &quot;en&quot;, type = &quot;x&quot; }\\"')
    })

    it("does not take a `lang` inside an attribute value as the mark", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "lang-in-value.html")
      const source = `<script :setup="{ lang = 'ts' }">let n = 1</script><p>{{ n }}</p>`
      await writeFile(file, source)
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      // no lang attribute at all: a JS block, left byte-for-byte
      expect(code).toContain(JSON.stringify(source))
    })

    it("reads unquoted and single-quoted marks, any case", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "lang-spellings.html")
      await writeFile(
        file,
        `<script :setup LANG=ts>let a: number = 1</script><script type='text/typescript'>let b: number = 2</script><p>{{ a }}</p>`
      )
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain("let a = 1")
      expect(code).toContain("let b = 2")
      expect(code).not.toMatch(/LANG=|type=/)
    })

    it("leaves a lang it doesn't compile alone, for the runtime to warn about", async () => {
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const file = join(dir, "coffee.html")
      await writeFile(file, `<script :setup lang="coffee">x = 1</script><p>{{ x }}</p>`)
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain('lang=\\"coffee\\"')
    })

  })

  describe("modules resolution map (runtime)", () => {
    it("import() resolves from the map instead of fetching", async () => {
      const child = new Component79(`<p class="child">hi</p>`)
      const fetchSpy = vi.fn(() => { throw new Error("no fetch expected") })
      vi.stubGlobal("fetch", fetchSpy)
      try {
        const parent = new Component79(
          `
            <script :setup>
              const Child = await import("./child.html")
            </script>
            <div><Child></Child></div>
          `,
          { modules: { "./child.html": child } }
        )
        const container = document.createElement("div")
        parent.mount(container)
        await new Promise(resolve => setTimeout(resolve))

        expect(container.querySelector(".child")?.textContent).toBe("hi")
        expect(fetchSpy).not.toHaveBeenCalled()
        parent.destroy()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it("the map survives per-usage-site cloning of a nested definition", async () => {
      const leaf = new Component79(`<span class="leaf">leaf</span>`)
      const mid = new Component79(
        `
          <script :setup>
            const Leaf = await import("./leaf.html")
          </script>
          <div class="mid"><Leaf></Leaf></div>
        `,
        { modules: { "./leaf.html": leaf } }
      )
      const top = new Component79(`<section><Mid></Mid><Mid></Mid></section>`)
      const container = document.createElement("div")
      top.mount(container, { Mid: mid })
      await new Promise(resolve => setTimeout(resolve))

      expect(container.querySelectorAll(".leaf")).toHaveLength(2)
      top.destroy()
    })
  })

  describe("multi-template files", () => {
    it("re-exports a file's <template name> components by name", async () => {
      const file = fixture("list.html")
      const { code } = await plugin.load.call({}, `${file}?jq79`)

      expect(code).toContain("export default component")
      expect(code).toContain("export const Row = component.Row")
    })

    it("only exports the top-level declarations", async () => {
      const { code } = await plugin.load.call(
        {},
        `${fixture("list.html")}?jq79`
      )
      // one export, from the one top-level <template name="Row">
      expect(code.match(/^export const /gm)).toHaveLength(1)
    })

    it("bundles the file, and both components render", async () => {
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        plugins: [jq79()],
        resolve: { alias: { jq79: runtimePath } },
        build: {
          write: false,
          minify: false,
          lib: { entry: fixture("list-app.js"), formats: ["es"], fileName: "list-app" },
        },
      })
      const { code } = (Array.isArray(result) ? result[0] : result).output[0]

      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const bundlePath = join(dir, "list-app.mjs")
      await writeFile(bundlePath, code)
      const { List, Row } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)

      // the file's own component renders the sibling it declares, no import
      const container = document.createElement("div")
      List.mount(container)
      expect([...container.querySelectorAll(".row")].map(el => el.textContent)).toEqual(["a", "b"])
      List.destroy()

      // and the named export is that same definition, mountable on its own
      expect(Row).toBe(List.siblings.Row)
      const alone = document.createElement("div")
      Row.mount(alone, { label: "solo" })
      expect(alone.querySelector(".row")?.textContent).toBe("solo")
      Row.destroy()
    })
  })

  describe("vite build integration", () => {
    it("bundles an imported .html component that mounts and renders", async () => {
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        plugins: [jq79()],
        resolve: { alias: { jq79: runtimePath } },
        build: {
          write: false,
          minify: false,
          lib: { entry: fixture("app.js"), formats: ["es"], fileName: "app" },
        },
      })
      const { code } = (Array.isArray(result) ? result[0] : result).output[0]

      // the component travels inside the bundle - nothing left to fetch
      expect(code).toContain("Hello, ${name}!")

      // somewhere vitest can import from (inside the root, ignored by watch)
      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const bundlePath = join(dir, "app.mjs")
      await writeFile(bundlePath, code)
      const { UserCard, Component79 } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)

      // direct mount of the imported instance
      const container = document.createElement("div")
      UserCard.mount(container)
      expect(container.querySelector(".greeting")?.textContent).toBe("Hello, Ada!")
      UserCard.destroy()

      // the same import used as a definition: one instance per usage site
      const parent = new Component79(`
        <div class="wrap">
          <UserCard></UserCard>
          <UserCard></UserCard>
        </div>
      `)
      const container2 = document.createElement("div")
      parent.mount(container2, { UserCard })
      expect(container2.querySelectorAll(".greeting")).toHaveLength(2)
      parent.destroy()
    })

    it("bundles components imported from setup scripts - no runtime fetch", async () => {
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        plugins: [jq79()],
        resolve: { alias: { jq79: runtimePath } },
        build: {
          write: false,
          minify: false,
          lib: { entry: fixture("parent-app.js"), formats: ["es"], fileName: "parent-app" },
        },
      })
      const { code } = (Array.isArray(result) ? result[0] : result).output[0]

      // the child travels inside the bundle
      expect(code).toContain("Hello, ${name}!")

      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const bundlePath = join(dir, "parent-app.mjs")
      await writeFile(bundlePath, code)
      const { Parent } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)

      const fetchSpy = vi.fn(() => { throw new Error("no fetch expected") })
      vi.stubGlobal("fetch", fetchSpy)
      try {
        const container = document.createElement("div")
        Parent.mount(container)
        await new Promise(resolve => setTimeout(resolve))

        expect(container.querySelector(".parent .greeting")?.textContent).toBe("Hello, Ada!")
        expect(fetchSpy).not.toHaveBeenCalled()
        Parent.destroy()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it("compiles <style lang=\"scss\"> - nesting and @use resolved, then scoped at runtime", async () => {
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        plugins: [jq79()],
        resolve: { alias: { jq79: runtimePath } },
        build: {
          write: false,
          minify: false,
          lib: { entry: fixture("sass-app.js"), formats: ["es"], fileName: "sass-app" },
        },
      })
      const { code } = (Array.isArray(result) ? result[0] : result).output[0]

      // the SCSS is gone from the bundle: nesting flattened, @use variable inlined
      expect(code).not.toContain("@use")
      expect(code).not.toContain("$brand")
      expect(code).toContain("rebeccapurple")
      expect(code).not.toContain('lang=\\"scss\\"') // the tag the runtime parses is plain CSS

      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const bundlePath = join(dir, "sass-app.mjs")
      await writeFile(bundlePath, code)
      const { SassCard } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      const container = document.createElement("div")
      SassCard.mount(container)

      // compiled CSS reaching the runtime is scoped like any other stylesheet
      const scope = container.querySelector(".sass-card")?.getAttribute("data-jq79")
      const css = SassCard.styles.map((style: any) => style.scoped ?? style.content).join("\n")
      expect(scope).toBeTruthy()
      expect(css).toContain(`.sass-card[data-jq79="${scope}"]`)
      expect(css).toContain(`.sass-card .label[data-jq79="${scope}"]`) // scss nesting, flattened
      expect(css).toContain("rebeccapurple")
      expect(warn).not.toHaveBeenCalled() // it went through the plugin: nothing to warn about

      warn.mockRestore()
      SassCard.destroy()
    })

    it("compiles <script lang=\"ts\"> - types stripped, the annotated `let` still reactive", async () => {
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        plugins: [jq79()],
        resolve: { alias: { jq79: runtimePath } },
        build: {
          write: false,
          minify: false,
          lib: { entry: fixture("ts-app.js"), formats: ["es"], fileName: "ts-app" },
        },
      })
      const { code } = (Array.isArray(result) ? result[0] : result).output[0]

      expect(code).not.toContain("interface Label")
      expect(code).not.toContain("import type")

      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const bundlePath = join(dir, "ts-app.mjs")
      await writeFile(bundlePath, code)
      const { TsCard } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)

      const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
      const fetchSpy = vi.fn(() => { throw new Error("no fetch expected") })
      vi.stubGlobal("fetch", fetchSpy)
      try {
        const container = document.createElement("div")
        TsCard.mount(container)
        await new Promise(resolve => setTimeout(resolve))

        // "Ada" and the ×1 are the signature's own defaults: they only land if
        // `{ label = 'Ada', step = 1 as number }: Props` still parsed as a
        // props pattern after the plugin was done with it
        expect(container.querySelector(".ts-card .label")?.textContent).toBe("Ada 4")
        // the child came out of the bundle, not the network
        expect(container.querySelector(".ts-card .greeting")?.textContent).toBe("Hello, Ada!")
        expect(fetchSpy).not.toHaveBeenCalled()

        // the whole point: `let count: number = 2` is a store variable, not a
        // labeled statement that assigned to `number` and declared nothing
        TsCard.data.count = 5
        expect(container.querySelector(".ts-card .label")?.textContent).toBe("Ada 10")

        expect(warn).not.toHaveBeenCalled() // it went through the plugin
        TsCard.destroy()
      } finally {
        vi.unstubAllGlobals()
        warn.mockRestore()
      }
    })

    it("compiles a typed factory script marked with `type`, keeping its static child import", async () => {
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        plugins: [jq79()],
        resolve: { alias: { jq79: runtimePath } },
        build: {
          write: false,
          minify: false,
          lib: { entry: fixture("ts-factory-app.js"), formats: ["es"], fileName: "ts-factory-app" },
        },
      })
      const { code } = (Array.isArray(result) ? result[0] : result).output[0]

      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const bundlePath = join(dir, "ts-factory-app.mjs")
      await writeFile(bundlePath, code)
      const { TsFactoryCard } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)

      const fetchSpy = vi.fn(() => { throw new Error("no fetch expected") })
      vi.stubGlobal("fetch", fetchSpy)
      try {
        const container = document.createElement("div")
        TsFactoryCard.mount(container)
        await new Promise(resolve => setTimeout(resolve))

        // a factory declares its props in its *first parameter*, which sits in
        // the body - so the body's own transform is what makes a typed one
        // readable. Both defaults of `({ label = "Grace", step = 1 }: Props)`
        // landing is the proof it still parsed as a props pattern. The block is
        // marked `type="text/typescript"` rather than `lang="ts"`: the mark an
        // editor reads, through a real build
        expect(container.querySelector(".ts-factory h2")?.textContent).toBe("Grace 3")
        expect(container.querySelector(".ts-factory .greeting")?.textContent).toBe("Hello, Ada!")
        expect(fetchSpy).not.toHaveBeenCalled()
        TsFactoryCard.destroy()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it("bundles a factory-script component with a static child import", async () => {
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        plugins: [jq79()],
        resolve: { alias: { jq79: runtimePath } },
        build: {
          write: false,
          minify: false,
          lib: { entry: fixture("factory-app.js"), formats: ["es"], fileName: "factory-app" },
        },
      })
      const { code } = (Array.isArray(result) ? result[0] : result).output[0]

      expect(code).toContain("Hello, ${name}!") // the child travels inside the bundle

      const dir = BUNDLE_DIR
      await mkdir(dir, { recursive: true })
      const bundlePath = join(dir, "factory-app.mjs")
      await writeFile(bundlePath, code)
      const { FactoryCard } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)

      const fetchSpy = vi.fn(() => { throw new Error("no fetch expected") })
      vi.stubGlobal("fetch", fetchSpy)
      try {
        const container = document.createElement("div")
        FactoryCard.mount(container)
        await new Promise(resolve => setTimeout(resolve))

        expect(container.querySelector(".factory h2")?.textContent).toBe("Factory 4")
        expect(container.querySelector(".factory .greeting")?.textContent).toBe("Hello, Ada!")
        expect(fetchSpy).not.toHaveBeenCalled()
        FactoryCard.destroy()
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  // the plugin's side of Component79.safeEval - see tests/safeEval.test.ts for
  // the runtime's, tests/precompile.test.ts for the generator's, and
  // scripts/check-csp.mjs for a real CSP in a real browser
  describe("safeEval", () => {
    const RealFunction = globalThis.Function
    const blockEval = () => {
      globalThis.Function = new Proxy(RealFunction, {
        construct() { throw new EvalError("Refused to evaluate a string as JavaScript because 'unsafe-eval' is not allowed") },
      })
    }

    afterEach(() => {
      globalThis.Function = RealFunction
      delete (globalThis as any).__jq79precompiled
      vi.restoreAllMocks()
    })

    it("takes true and { nonce: true } - and false, or nothing, for off", () => {
      for (const safeEval of [true, false, {}, { nonce: true }, undefined]) {
        expect(() => jq79({ safeEval })).not.toThrow()
      }
    })

    it("emits one precompiled script for the build, which every component's module waits for; off, the module is unchanged", async () => {
      const files = [fixture("user-card.html"), fixture("parent.html")]
      const emitted: any[] = []
      const context = {
        warn: () => {},
        emitFile: (asset: any) => { emitted.push(asset); return "ref0" },
        getModuleIds: () => [...files.map(file => `${file}?jq79`), fixture("app.js")][Symbol.iterator](),
        getFileName: () => "assets/jq79-precompiled-abc.js",
      }
      const on: any = jq79({ safeEval: true })
      on.buildStart.call(context)
      const codes: string[] = []
      for (const file of files) codes.push((await on.load.call(context, `${file}?jq79`)).code)

      // nothing is emitted while modules load: the build doesn't know them all yet
      expect(emitted).toEqual([])
      for (const code of codes) {
        expect(code).toContain('import { safeEval } from "virtual:jq79/safe-eval"')
        expect(code).toContain('await safeEval(Component79, "__JQ79_PRECOMPILED_URL__")')
      }

      await on.buildEnd.call(context)
      expect(emitted).toHaveLength(1)
      expect(emitted[0]).toMatchObject({ type: "asset", name: "jq79-precompiled.js" })
      // one push, holding both components' functions
      const source: string = emitted[0].source
      expect(source.match(/__jq79precompiled = /g)).toHaveLength(1)
      expect(source).toContain("(self.__jq79precompiled = self.__jq79precompiled || []).push(")
      expect(source).toContain("Hello, ${name}!")
      expect(source).toContain('$__import("./user-card.html")')
      // the text of the scripts is there once, as code, and not in the components
      expect(source.split("Hello, ${name}!")).toHaveLength(2)
      expect(codes.join("")).not.toContain("Hello, ${name}!")

      // the placeholder becomes the URL import.meta.ROLLUP_FILE_URL_<ref> would have rendered
      const chunk = { fileName: "assets/index-xyz.js" }
      const rendered = on.renderChunk.call(context, `await safeEval(pe, "__JQ79_PRECOMPILED_URL__");\n`, chunk)
      expect(rendered).toEqual({ code: `await safeEval(pe, new URL("jq79-precompiled-abc.js", import.meta.url).href);\n`, map: null })
      expect(on.renderChunk.call(context, "const a = 1\n", chunk)).toBe(null)

      const resolved = await on.resolveId.call({}, "virtual:jq79/safe-eval", `${files[0]}?jq79`)
      // a Vite page's functions come from its build: it never registers the worker
      expect(await on.load.call({}, resolved)).toContain('Component79.safeEval({"worker":false})')
      const nonce: any = jq79({ safeEval: { nonce: true } })
      expect(await nonce.load.call({}, resolved)).toContain('Component79.safeEval({"nonce":true,"worker":false})')

      const { code: off } = await plugin.load.call({}, `${files[0]}?jq79`)
      expect(off).not.toContain("safeEval")
    })

    it("a build's script holds each function once, in the same order whatever order the components loaded in", async () => {
      const dir = join(BUNDLE_DIR, "shared-src")
      await mkdir(dir, { recursive: true })
      const a = join(dir, "a.html")
      const b = join(dir, "b.html")
      await writeFile(a, `<p>{{ name }}</p><i>{{ only.a }}</i>`)
      await writeFile(b, `<p>{{ name }}</p><b>{{ only.b }}</b>`)

      const scriptFor = async (order: string[], graph = order) => {
        const emitted: any[] = []
        const context = {
          warn: () => {},
          emitFile: (asset: any) => { emitted.push(asset); return "ref0" },
          getModuleIds: () => graph.map(file => `${file}?jq79`)[Symbol.iterator](),
        }
        const on: any = jq79({ safeEval: true })
        on.buildStart.call(context)
        for (const file of order) await on.load.call(context, `${file}?jq79`)
        await on.buildEnd.call(context)
        return emitted[0]?.source as string | undefined
      }
      const registered = (source: string) => {
        const self: any = {}
        new Function("self", source)(self)
        return self.__jq79precompiled.map(([key]: [string]) => key)
      }

      const source = (await scriptFor([a, b]))!
      const keys = registered(source)
      const expected = new Set([...precompile(await readFile(a, "utf8")), ...precompile(await readFile(b, "utf8"))]
        .map(([params, body]) => functionKey(params, body)))
      expect(new Set(keys)).toEqual(expected)
      expect(keys).toHaveLength(expected.size) // `{{ name }}` is in both, and in the script once
      expect(await scriptFor([b, a])).toBe(source) // same sources, same bytes, same hash

      // a component that has left the module graph leaves the script too
      expect(registered((await scriptFor([a, b], [a]))!)).toHaveLength(precompile(await readFile(a, "utf8")).length)
      // and a build with no component emits nothing
      expect(await scriptFor([], [])).toBeUndefined()
    })

    it("in dev, serves the precompiled script it compiled - and nothing else", async () => {
      const file = fixture("user-card.html")
      const dev: any = jq79({ safeEval: true })
      dev.configResolved({ command: "serve", base: "/", root: resolve("tests") })
      let middleware: any
      dev.configureServer({ middlewares: { use: (fn: any) => { middleware = fn } } })
      const { code } = await dev.load.call({ warn: () => {} }, `${file}?jq79`)
      const url = /await safeEval\(Component79, "([^"]+)"\)/.exec(code)?.[1]
      expect(url).toMatch(/^\/@jq79\/precompiled\.js\?id=0&v=\d+$/)

      const serve = (path: string) => new Promise<{ body?: string; next?: true }>(done => {
        middleware({ url: path }, { setHeader: () => {}, end: (body: string) => done({ body }) }, () => done({ next: true }))
      })
      expect((await serve(url!)).body).toContain("self.__jq79precompiled")
      expect(await serve("/@jq79/precompiled.js?id=7")).toEqual({ next: true })
      expect(await serve("/other.js")).toEqual({ next: true })
    })

    // a lib build written to disk, every file where the chunk's
    // `new URL(asset, import.meta.url)` looks for it
    const buildSafeApp = async (name: string, safeEval: any, entry = fixture("app.js"), minify = false) => {
      const warnings: string[] = []
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        plugins: [jq79({ safeEval })],
        resolve: { alias: { jq79: runtimePath } },
        customLogger: { ...createLogger("silent"), warn: (message: string) => { warnings.push(message) } } as any,
        build: {
          write: false,
          minify,
          lib: { entry, formats: ["es"], fileName: "app" },
        },
      })
      const output = (Array.isArray(result) ? result[0] : result).output
      const dir = join(BUNDLE_DIR, name)
      await mkdir(dir, { recursive: true })
      for (const file of output) await writeFile(join(dir, file.fileName), file.type === "chunk" ? file.code : file.source)
      const chunk = output.find((file: any) => file.type === "chunk")
      return {
        warnings,
        code: chunk.code as string,
        script: String(output.find((file: any) => file.type === "asset")?.source),
        assets: output.filter((file: any) => file.type === "asset").map((file: any) => file.fileName),
        load: () => import(`${pathToFileURL(join(dir, chunk.fileName)).href}?t=${Date.now()}`),
      }
    }

    // what a browser does with a <script src> the loader appends: run the file
    // and fire `load`. jsdom fetches no scripts, so this stands in for it -
    // everything else appended (styles, a nonce's inline script) goes through
    const loadScripts = () => {
      const loaded: { src: string; nonce: string | null }[] = []
      const append = document.head.append.bind(document.head)
      vi.spyOn(document.head, "append").mockImplementation((...nodes: (Node | string)[]) => {
        for (const node of nodes) {
          if (node instanceof HTMLScriptElement && /\/jq79-precompiled[^/]*\.js$/.test(node.src)) {
            loaded.push({ src: node.src, nonce: node.getAttribute("nonce") })
            new RealFunction("self", readFileSync(fileURLToPath(node.src), "utf8"))(globalThis)
            queueMicrotask(() => node.dispatchEvent(new Event("load")))
          } else append(node)
        }
      })
      return loaded
    }

    // every <script> appended without a src: what the nonce route builds
    const watchInlineScripts = () => {
      const records: MutationRecord[] = []
      const observer = new MutationObserver(batch => { records.push(...batch) })
      observer.observe(document.head, { childList: true })
      return () => {
        records.push(...observer.takeRecords())
        observer.disconnect()
        return records
          .flatMap(record => Array.from(record.addedNodes))
          .filter((node): node is HTMLScriptElement => node instanceof HTMLScriptElement && !node.src && node.type !== "application/json")
          .map(script => script.getAttribute("nonce"))
      }
    }

    it("safeEval: true - bundles an app that renders from its precompiled script alone, with eval blocked", async () => {
      const app = await buildSafeApp("safe-app", true, fixture("parent-app.js"))
      expect(app.assets).toEqual(["jq79-precompiled.js"])
      const loaded = loadScripts()
      const inline = watchInlineScripts()
      const error = vi.spyOn(console, "error").mockImplementation(() => {})

      const { Parent } = await app.load()
      blockEval()
      const container = document.createElement("div")
      Parent.mount(container)
      await new Promise(resolve => setTimeout(resolve, 10))

      expect(container.querySelector(".greeting")?.textContent).toBe("Hello, Ada!")
      // two component modules wait for it, and it is loaded once
      expect(loaded.map(script => script.src.split("/").pop())).toEqual(["jq79-precompiled.js"])
      expect(inline()).toEqual([]) // nothing built on the page
      expect(error).not.toHaveBeenCalled()
      Parent.destroy()
    })

    // every kind of script, without its text: what the runtime read off it has
    // to come from the precompiled script. `$emit` and `name` are what a full
    // minifier gets wrong under `with`: a parameter renamed to a name of the
    // component's, and a read that looks unused
    it.each([false, true])("safeEval: true - scripts ship compiled and nothing else (minify: %s)", async minify => {
      const dir = join(BUNDLE_DIR, `scripts-src-${minify}`)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, "all.html"), `
        <script :setup="{ first, step = 1 + 1 }">
          let name = "a"
          let t = "mine"
          let e = "also mine"
          let runs = 0
          const add = () => { name = name + first; $emit("added", name) }
          $: { name; runs = $raw(untouched.n += 1) }
          const total = step * 10
        </script>
        <script :setup :mounted>let late = "late " + first</script>
        <template name="Made"><script>export default ({ from = "nobody" }, { $emit }) => ({ text: \`made by \${from}\`, spaces: "a   b" })</script><u>{{ text }}, {{ spaces }}</u></template>
        <button @click="add()">{{ name }} {{ t }} {{ e }} {{ total }} {{ runs }}</button><i>{{ late }}</i><Made :from="first" /><Made />
        <select><option>given to the page as source</option></select>`)
      await writeFile(join(dir, "asks.html"), `<script :setup>const got = import("/served.js").catch(() => "none")</script><p>{{ typeof got }}</p>`)
      await writeFile(join(dir, "app.js"), `import All from "./all.html"\nimport Asks from "./asks.html"\nexport { All, Asks }\n`)
      const app = await buildSafeApp(`scripts-app-${minify}`, true, join(dir, "app.js"), minify)

      expect(app.code).not.toContain("made by")
      expect(app.code).not.toContain("mine")
      expect(app.code).toContain("/served.js") // the page loads that one: its text stays, to be preloaded
      expect(app.script.includes("anonymous($scope,$r) {") || app.script.includes("anonymous($scope,$r\n)")).toBe(!minify)

      loadScripts()
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      const { All, Asks } = await app.load()
      blockEval()
      const container = document.createElement("div")
      const heard: string[] = []
      All.on("added", (event: any) => { heard.push(event.detail) })
      ;(globalThis as any).untouched = { n: 0 }
      All.mount(container, { first: "Ada" })
      await new Promise(resolve => setTimeout(resolve))
      const button = container.querySelector("button")!
      const runs = (globalThis as any).untouched.n
      expect(button.textContent).toBe(`a mine also mine 20 ${runs}`)
      expect(container.querySelector("i")?.textContent).toBe("late Ada")
      expect(Array.from(container.querySelectorAll("u"), u => u.textContent)).toEqual(["made by Ada, a   b", "made by nobody, a   b"])
      button.click()
      // the effect read `name`, and ran again for it
      expect(button.textContent).toBe(`aAda mine also mine 20 ${runs + 1}`)
      expect(heard).toEqual(["aAda"])
      Asks.mount(container)
      expect(container.querySelector("p")?.textContent).toBe("object")
      expect(error).not.toHaveBeenCalled()
      delete (globalThis as any).untouched
      All.destroy()
      Asks.destroy()
    })

    it("safeEval: true - a build warns about what doesn't compile, and the page renders it as eval would", async () => {
      const dir = join(BUNDLE_DIR, "broken-src")
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, "broken.html"), `<p class="bad">{{ a b }}</p><p class="good">{{ ok }}</p>`)
      await writeFile(join(dir, "app.js"), `import Broken from "./broken.html"\nexport { Broken }\n`)
      const app = await buildSafeApp("broken-app", true, join(dir, "app.js"))
      expect(app.warnings.some(warning => /broken\.html/.test(warning) && /a b/.test(warning))).toBe(true)

      loadScripts()
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      const { Broken } = await app.load()
      blockEval()
      const container = document.createElement("div")
      Broken.mount(container, { ok: "fine" })
      expect(container.querySelector(".bad")?.textContent).toBe("")
      expect(container.querySelector(".good")?.textContent).toBe("fine")
      expect(error).not.toHaveBeenCalled()
      Broken.destroy()
    })

    it("safeEval: { nonce: true } - precompiled first, with the page's nonce on its script; what the build never saw goes through the nonce", async () => {
      const app = await buildSafeApp("nonce-app", { nonce: true })
      const pageScript = document.createElement("script")
      pageScript.type = "application/json"
      pageScript.setAttribute("nonce", "r4nd0m")
      document.head.append(pageScript)
      const loaded = loadScripts()
      const inline = watchInlineScripts()
      try {
        const { UserCard, Component79 } = await app.load()
        blockEval()
        const container = document.createElement("div")
        UserCard.mount(container)
        await new Promise(resolve => setTimeout(resolve))
        expect(container.querySelector(".greeting")?.textContent).toBe("Hello, Ada!")
        expect(loaded).toEqual([expect.objectContaining({ nonce: "r4nd0m" })])
        expect(inline()).toEqual([]) // all of it precompiled

        const built = watchInlineScripts()
        const extra = document.createElement("div")
        new Component79(`<i>{{ n * 2 }}</i>`).mount(extra, { n: 21 })
        expect(extra.textContent).toBe("42")
        const nonces = built()
        expect(nonces.length).toBeGreaterThan(0)
        expect(new Set(nonces)).toEqual(new Set(["r4nd0m"]))
        UserCard.destroy()
      } finally {
        pageScript.remove()
      }
    })

    // an app build: pages as Vite builds them, not a lib
    const buildPages = async (name: string, safeEval: any, config: Record<string, any> = {}) => {
      const root = join(BUNDLE_DIR, name)
      await mkdir(join(root, "nested"), { recursive: true })
      for (const file of ["user-card.html", "parent.html"]) await writeFile(join(root, file), await readFile(fixture(file), "utf8"))
      const page = (main: string) => `<!doctype html><html><head><script type="module" src="${main}"></script></head><body></body></html>`
      const pages: Record<string, [string, string, string]> = {
        // [page, its module, the module's source]
        main: ["index.html", "main.js", `import Parent from "./parent.html"\nParent.mount(document.body)\n`],
        nested: ["nested/page.html", "nested/main.js", `import { shared } from "../shared.js"\nshared.mount(document.body)\n`],
        lazy: ["lazy.html", "lazy.js", `document.body.onclick = () => import("./user-card.html").then(m => m.default.mount(document.body))\n`],
        plain: ["plain.html", "plain.js", `document.body.textContent = "no components here"\n`],
        // entries that are nothing but an import of a shared chunk: Vite writes
        // no <script> for them, only for the chunk they import
        bootA: ["boot-a.html", "boot-a.js", `import "./boot.js"\n`],
        bootB: ["boot-b.html", "boot-b.js", `import "./boot.js"\n`],
      }
      await writeFile(join(root, "shared.js"), `import UserCard from "./user-card.html"\nexport const shared = UserCard\n`)
      await writeFile(join(root, "boot.js"), `import Parent from "./parent.html"\nParent.mount(document.body)\n`)
      for (const [html, main, code] of Object.values(pages)) {
        await writeFile(join(root, html), page(`./${main.split("/").pop()}`))
        await writeFile(join(root, main), code)
      }
      const result: any = await build({
        configFile: false,
        logLevel: "silent",
        root,
        plugins: [jq79({ safeEval })],
        resolve: { alias: { jq79: runtimePath } },
        ...config,
        build: {
          write: false,
          minify: false,
          rollupOptions: { input: Object.fromEntries(Object.entries(pages).map(([key, [html]]) => [key, join(root, html)])) },
        },
      })
      const output: any[] = (Array.isArray(result) ? result[0] : result).output
      const html = (file: string) => output.find(out => out.fileName === file)?.source as string
      return { output, html, precompiled: output.find(out => /jq79-precompiled/.test(out.fileName))?.fileName as string | undefined }
    }
    const preloads = (html: string) => [...html.matchAll(/<link rel="preload" as="script"[^>]*>/g)].map(match => match[0])

    // what a browser on `pageUrl` would fetch: for the <link>, its href against
    // the page; for the modules, the URL each chunk the page loads asks for -
    // new URL(<path>, import.meta.url), with import.meta.url the chunk's <script
    // src>, or a chunk it imports, which sits beside it
    const fetchedFrom = (app: Awaited<ReturnType<typeof buildPages>>, page: string, pageUrl: string) => {
      const html = app.html(page)
      const link = /<link rel="preload" as="script"[^>]*href="([^"]+)"/.exec(html)?.[1]
      const chunks = app.output.filter(out => out.type === "chunk")
      const modules = new Set<string>()
      for (const [, src] of html.matchAll(/<script type="module"[^>]*src="([^"]+)"/g)) {
        const entry = chunks.find(chunk => src.replace(/[?#].*$/, "").endsWith(chunk.fileName))
        const loaded = [entry, ...chunks.filter(chunk => entry?.imports.includes(chunk.fileName))]
        for (const chunk of loaded) {
          const chunkUrl = new URL(posix.relative(posix.dirname(entry.fileName), chunk.fileName), new URL(src, pageUrl))
          for (const [, path] of chunk.code.matchAll(/await safeEval\([^,]+, new URL\("([^"]+)", import\.meta\.url\)\.href\)/g)) {
            modules.add(new URL(path, chunkUrl).href)
          }
        }
      }
      return { link: link && new URL(link, pageUrl).href, modules: [...modules] }
    }

    it("safeEval - an app's pages preload the precompiled script, when their entry waits for it", async () => {
      const app = await buildPages("preload-app", true)
      expect(app.precompiled).toMatch(/^assets\/jq79-precompiled-[\w-]+\.js$/)

      // statically imported, from the entry or from a chunk it imports
      expect(preloads(app.html("index.html"))).toEqual([`<link rel="preload" as="script" href="/${app.precompiled}">`])
      expect(preloads(app.html("nested/page.html"))).toEqual([`<link rel="preload" as="script" href="/${app.precompiled}">`])
      // an entry with no <script> of its own: the link is found from the chunk it imports
      expect(preloads(app.html("boot-a.html"))).toEqual([`<link rel="preload" as="script" href="/${app.precompiled}">`])
      expect(preloads(app.html("boot-a.html"))).toEqual(preloads(app.html("boot-b.html")))
      // behind import(), or not at all: the page would preload what it doesn't use yet
      expect(preloads(app.html("lazy.html"))).toEqual([])
      expect(preloads(app.html("plain.html"))).toEqual([])
      for (const page of ["index.html", "nested/page.html", "boot-a.html"]) {
        const fetched = fetchedFrom(app, page, `https://example.test/${page}`)
        expect(fetched.modules).toEqual([fetched.link])
      }

      // every module asks for the same file, the one the pages preload
      const urls = new Set(app.output.filter(out => out.type === "chunk")
        .flatMap(chunk => [...chunk.code.matchAll(/await safeEval\([^,]+, new URL\("([^"]+)", import\.meta\.url\)\.href\)/g)]
          .map(match => new URL(match[1], `https://example.test/${chunk.fileName}`).pathname)))
      expect(urls).toEqual(new Set([`/${app.precompiled}`]))
    })

    it("safeEval - the preload follows a relative base, and takes Vite's html.cspNonce", async () => {
      const app = await buildPages("preload-relative-app", { nonce: true }, { base: "./", html: { cspNonce: "N0NCE" } })
      const [main] = preloads(app.html("index.html"))
      const [nested] = preloads(app.html("nested/page.html"))
      expect(main).toMatch(new RegExp(`href="\\./${app.precompiled}"`))
      expect(nested).toMatch(new RegExp(`href="\\.\\./${app.precompiled}"`))
      // a preload is checked against script-src: under a nonce policy it needs the nonce
      expect(main).toContain(`nonce="N0NCE"`)
      expect(nested).toContain(`nonce="N0NCE"`)
      for (const page of ["index.html", "nested/page.html", "boot-a.html"]) {
        const fetched = fetchedFrom(app, page, `https://example.test/app/${page}`)
        expect(fetched.modules).toEqual([fetched.link])
      }
    })

    it("safeEval - the preload follows renderBuiltUrl, to where the modules ask for the script", async () => {
      const app = await buildPages("preload-cdn-app", true, {
        experimental: { renderBuiltUrl: (file: string) => `https://cdn.example.test/v1/${file}?from=cdn` },
      })
      expect(preloads(app.html("index.html"))).toEqual([`<link rel="preload" as="script" href="https://cdn.example.test/v1/${app.precompiled}">`])
      for (const page of ["index.html", "nested/page.html", "boot-a.html"]) {
        const fetched = fetchedFrom(app, page, `https://example.test/${page}`)
        expect(fetched.link).toBe(`https://cdn.example.test/v1/${app.precompiled}`)
        expect(fetched.modules).toEqual([fetched.link])
      }
    })

    it("safeEval off - no precompiled script, and nothing preloaded", async () => {
      const app = await buildPages("preload-off-app", false)
      expect(app.precompiled).toBeUndefined()
      expect(preloads(app.html("index.html"))).toEqual([])
    })

    it("safeEval: { nonce: true } - on a page with no nonce, says so once, however many components the app imports", async () => {
      // parent.html imports user-card.html: two component modules, one call
      const app = await buildSafeApp("nonce-missing-app", { nonce: true }, fixture("parent-app.js"))
      loadScripts()
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      const bundle = await app.load()
      expect(bundle.Parent).toBeDefined()
      await new Promise(resolve => setTimeout(resolve))
      const messages = error.mock.calls.map(args => String(args[0]))
      expect(messages.filter(message => /found no nonce on this page/.test(message))).toHaveLength(1)
    })
  })
})
