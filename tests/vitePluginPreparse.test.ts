import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, it, expect } from "vitest"
import { build } from "vite"
import { jq79 } from "../dev/vite"
import { parseComponent } from "../src/precompile"

// a build ships each component parsed, where the strict reader can read it
// exactly (RECORD/2026-12-02.parsed-components-in-builds.md); dev, and any file
// it can't read, ship the source as before

const fixture = (name: string) => resolve("tests/fixtures", name)
const runtimePath = resolve("src/jq79.ts")
const BUNDLE_DIR = resolve("node_modules/.cache/jq79-tests", `preparse-${process.pid}`)

const loadAs = async (command: "build" | "serve", file: string, options = {}) => {
  const plugin: any = jq79(options)
  plugin.configResolved({ command, base: "/", root: resolve("tests") })
  const { code } = await plugin.load.call({ warn: () => {}, addWatchFile: () => {} }, `${file}?jq79`)
  return code as string
}

describe("preparse", () => {
  it("a build ships the component parsed, not its source", async () => {
    const file = fixture("user-card.html")
    const source = await readFile(file, "utf8")
    const code = await loadAs("build", file)
    expect(code).toContain("Component79.parsed(")
    expect(code).toContain(JSON.stringify(parseComponent(source)))
    expect(code).not.toContain(JSON.stringify(source))
    expect(code).not.toContain("import.meta.hot")
  })

  it("dev ships the source, for hot reload", async () => {
    const file = fixture("user-card.html")
    const code = await loadAs("serve", file)
    expect(code).toContain(JSON.stringify(await readFile(file, "utf8")))
    expect(code).not.toContain("Component79.parsed(")
  })

  it("`preparse: false` ships the source in a build too", async () => {
    const file = fixture("user-card.html")
    const code = await loadAs("build", file, { preparse: false })
    expect(code).toContain(JSON.stringify(await readFile(file, "utf8")))
    expect(code).not.toContain("Component79.parsed(")
  })

  it("a file the strict reader can't read ships as source", async () => {
    const dir = resolve("node_modules/.cache/jq79-tests", `preparse-src-${process.pid}`)
    await mkdir(dir, { recursive: true })
    const file = join(dir, "picker.html")
    const source = `<select><option :each="o in options">{{ o }}</option></select>`
    await writeFile(file, source)
    const code = await loadAs("build", file)
    expect(code).toContain(JSON.stringify(source))
    expect(code).toContain("new Component79(src")
  })

  it("a built bundle with parsed components mounts and renders", async () => {
    const result: any = await build({
      configFile: false,
      logLevel: "silent",
      plugins: [jq79()],
      resolve: { alias: { jq79: runtimePath } },
      build: { write: false, minify: false, lib: { entry: fixture("parent-app.js"), formats: ["es"], fileName: "app" } },
    })
    const { code } = (Array.isArray(result) ? result[0] : result).output[0]
    expect(code).toContain("Component79.parsed(")
    await mkdir(BUNDLE_DIR, { recursive: true })
    const bundlePath = join(BUNDLE_DIR, "app.mjs")
    await writeFile(bundlePath, code)
    const { Parent } = await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)
    const container = document.createElement("div")
    Parent.mount(container)
    // the parent, and the child its setup script imported - both parsed
    await new Promise(done => setTimeout(done, 0))
    expect(container.querySelector(".parent .greeting")?.textContent).toBe("Hello, Ada!")
    Parent.destroy()
  })
})
