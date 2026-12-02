import { describe, it, expect, vi } from "vitest"
import { Component79 } from "../src/jq79"
import { readComponent } from "../src/strict-html"
import { fuzzCase } from "./setup/html-fuzz"

// random markup (tests/setup/html-fuzz.ts) - from the parser's sharp edges, and
// well-formed with one thing broken - and the strict reading held against the
// runtime's on each: it may give up, it may not differ. Seeded, so a failure
// names its case. FUZZ_CASES=20000 for a long run, FUZZ_STATS=1 to see why it
// gave up where it did
const CASES = Number(process.env.FUZZ_CASES ?? 400)

const partsOf = (component: Component79) => {
  const c = component as any
  return { template: c.template, scripts: c.scripts, styles: c.styles }
}

describe("parseComponent, fuzzed", () => {
  it(`gives up or agrees with the runtime on ${CASES} random files`, { timeout: 600_000 }, () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    let parsed = 0
    const reasons = new Map<string, number>()
    const samples = new Map<string, string>()
    let withSvg = 0
    let withTable = 0
    for (let seed = 1; seed <= CASES; seed++) {
      const source = fuzzCase(seed)
      const read = readComponent(source)
      if (!("file" in read)) {
        if (process.env.FUZZ_STATS && seed % 2 === 0) reasons.set(read.reason.replace(/[<"].*/, "…"), (reasons.get(read.reason.replace(/[<"].*/, "…")) ?? 0) + 1)
        if (process.env.FUZZ_STATS && seed % 2 === 0) samples.set(read.reason.replace(/[<"].*/, "…"), read.reason)
        continue
      }
      parsed++
      if (source.includes("<svg")) withSvg++
      if (source.includes("<table")) withTable++
      let runtime: Component79
      try {
        runtime = new Component79(source)
      } catch {
        continue // the runtime rejects it (a bad :if chain…): nothing to compare
      }
      let built: Component79 | null = null
      try {
        built = Component79.parsed(read.file)
      } catch (error) {
        throw new Error(`seed ${seed}: the parsed file threw where the source didn't: ${error}\n${source}`)
      }
      try {
        expect(partsOf(built)).toEqual(partsOf(runtime))
      } catch (error) {
        throw new Error(`seed ${seed} differs:\n${source}\n${(error as Error).message}`)
      }
    }
    // some of it must be read, or this proves nothing
    if (process.env.FUZZ_STATS) console.info([...reasons].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${n} ${samples.get(r)}`).join("\n"))
    if (process.env.FUZZ_STATS) console.info(`fuzz: ${parsed} of ${CASES} read, ${withSvg} with <svg>, ${withTable} with a table`)
    expect(parsed).toBeGreaterThan(CASES * 0.3)
  })
})
