// Does the strict reader build the tree a browser builds?
//
// A build parses components in node (parseComponent, src/strict-html.ts) and the
// page skips the parse (Component79.parsed) -
// RECORD/2026-12-02.parsed-components-in-builds.md. The unit tests hold the
// strict reading against jsdom's parser (parse5); this holds it against real
// engines: every component in the repo, any extra files or directories given on
// the command line, and the fuzz corpus (tests/setup/html-fuzz.ts). For each,
// the component Component79.parsed() builds from the strict reading must be the
// one the engine's own parse gives `new Component79(source)` - or the strict
// reader must have given up. Any difference fails.
//
//   npm run build && npm run check:strict-html -- [file-or-dir…] [--cases N]
//
// chromium only unless the other browsers are installed (CHROMIUM_PATH points at
// a Chromium of your own when Playwright's isn't). Needs node >= 22.6
// (it imports the fuzz generator's TypeScript directly).

import { chromium, firefox, webkit } from "playwright"
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { parseComponent } from "../dist/precompile.js"
import { fuzzCase } from "../tests/setup/html-fuzz.ts"

const args = process.argv.slice(2)
const casesAt = args.indexOf("--cases")
const CASES = casesAt === -1 ? 3000 : Number(args[casesAt + 1])
const extra = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--cases")

const htmlFiles = path =>
  statSync(path).isDirectory()
    ? readdirSync(path).filter(name => name !== "node_modules" && name !== "dist").flatMap(name => htmlFiles(join(path, name)))
    : path.endsWith(".html") ? [path] : []

const files = [...["tutorial", "tests/fixtures", "landing"].map(dir => resolve(dir)), ...extra.map(path => resolve(path))].flatMap(htmlFiles)
const sources = [
  ...files.map(file => ({ name: file, source: readFileSync(file, "utf8") })),
  ...Array.from({ length: CASES }, (_, i) => ({ name: `fuzz seed ${i + 1}`, source: fuzzCase(i + 1) })),
]
const cases = sources.flatMap(({ name, source }) => {
  const file = parseComponent(source)
  return file ? [{ name, source, file }] : []
})
console.log(`${sources.length} files, ${cases.length} read by the strict reader (${files.length} from disk, ${CASES} fuzzed)`)

const runtime = readFileSync(resolve("dist/jq79.js"), "utf8")
let failed = false

for (const [label, engine] of [["chromium", chromium], ["firefox", firefox], ["webkit", webkit]]) {
  const executablePath = label === "chromium" ? process.env.CHROMIUM_PATH : undefined
  if (!executablePath && !existsSync(engine.executablePath())) {
    console.log(`${label}: not installed, skipped`)
    continue
  }
  const browser = await engine.launch(executablePath ? { executablePath } : {})
  const page = await browser.newPage()
  await page.route("http://jq79.test/**", route =>
    route.fulfill(route.request().url().endsWith("/jq79.js")
      ? { contentType: "text/javascript", body: runtime }
      : { contentType: "text/html", body: "<!doctype html><title>check</title>" })
  )
  await page.goto("http://jq79.test/")
  const differences = await page.evaluate(async cases => {
    const { Component79 } = await import("/jq79.js")
    console.warn = () => {}
    console.error = () => {}
    const partsOf = c => JSON.stringify({ template: c.template, scripts: c.scripts, styles: c.styles })
    // a named template's stamp comes from different text in the two reads
    const unstamp = (c, json) => {
      const stamp = c.template.find(node => node.attrs?.["data-jq79"])?.attrs["data-jq79"]
      return stamp ? json.split(stamp).join("<scope>") : json
    }
    const found = []
    for (const { name, source, file } of cases) {
      let theirs
      try {
        theirs = new Component79(source)
      } catch {
        continue
      }
      const ours = Component79.parsed(file)
      if (partsOf(ours) !== partsOf(theirs)) {
        found.push({ name, source })
        continue
      }
      const names = Object.keys(theirs.siblings ?? {})
      if (names.join() !== Object.keys(ours.siblings ?? {}).join()) found.push({ name, source, what: "siblings" })
      for (const sibling of names) {
        if (unstamp(ours.siblings[sibling], partsOf(ours.siblings[sibling])) !== unstamp(theirs.siblings[sibling], partsOf(theirs.siblings[sibling]))) {
          found.push({ name, source, what: sibling })
        }
      }
    }
    return found
  }, cases)
  await browser.close()
  if (differences.length) {
    failed = true
    console.log(`${label}: ${differences.length} DIFFER`)
    differences.slice(0, 10).forEach(({ name, source, what }) => console.log(`  ${name}${what ? ` (${what})` : ""}:\n    ${source.slice(0, 300).replace(/\n/g, "\n    ")}`))
  } else {
    console.log(`${label}: all ${cases.length} the same`)
  }
}

process.exit(failed ? 1 : 0)
