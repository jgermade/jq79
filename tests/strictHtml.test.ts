import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { describe, it, expect, vi, afterEach } from "vitest"
import { Component79 } from "../src/jq79"
import { parseComponent, readComponent } from "../src/strict-html"

// parseComponent reads a file in node the way the runtime reads it with
// DOMParser - or returns null (RECORD/2026-12-02.parsed-components-in-builds.md).
// Held here against the runtime itself: the component Component79.parsed()
// builds from the strict reading must be the one `new Component79(source)`
// builds, file by file. jsdom's DOMParser is parse5, a conforming parser.

afterEach(() => vi.restoreAllMocks())

// what a component definition is made of, as data
const partsOf = (component: Component79) => {
  const c = component as any
  return { template: c.template, scripts: c.scripts, styles: c.styles, name: c.name }
}

// a named <template>'s stamp is hashed from different text by the two reads
// (its innerHTML at runtime, its source in node): equal up to that stamp
const unstamped = (value: unknown, stamp: string): unknown => JSON.parse(JSON.stringify(value).split(stamp).join("<scope>"))

const siblingStamp = (component: Component79): string | null => {
  const template = (component as any).template as { attrs: Record<string, string> }[]
  return template.find(node => node.attrs?.["data-jq79"])?.attrs["data-jq79"] ?? null
}

// the strict reading, as the component it builds, next to the runtime's: equal,
// or the strict reading gave up. Returns which
const compare = (source: string): "parsed" | "gave up" => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  const file = parseComponent(source)
  if (!file) return "gave up"
  const runtime = new Component79(source)
  const built = Component79.parsed(file)
  expect(partsOf(built)).toEqual(partsOf(runtime))
  const runtimeSiblings = Object.entries((runtime as any).siblings ?? {}) as [string, Component79][]
  const builtSiblings = (built as any).siblings ?? {}
  expect(Object.keys(builtSiblings)).toEqual(runtimeSiblings.map(([name]) => name))
  runtimeSiblings.forEach(([name, sibling]) => {
    const theirs = siblingStamp(sibling)
    const ours = siblingStamp(builtSiblings[name])
    expect(unstamped(partsOf(builtSiblings[name]), ours ?? "\0")).toEqual(unstamped(partsOf(sibling), theirs ?? "\0"))
  })
  return "parsed"
}

const htmlFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? htmlFiles(path) : name.endsWith(".html") ? [path] : []
  })

describe("parseComponent against the runtime's parse", () => {
  it("reads every component in the repo as the runtime does, or gives up", () => {
    const files = [
      ...htmlFiles(resolve("tutorial")),
      ...htmlFiles(resolve("tests/fixtures")),
      ...htmlFiles(resolve("landing")),
    ]
    const results = files.map(file => [file, compare(readFileSync(file, "utf8"))] as const)
    const parsed = results.filter(([, result]) => result === "parsed")
    // it must not get there by giving up on everything: the components a
    // build ships are what it is for
    expect(parsed.length / results.length).toBeGreaterThan(0.8)
  })

  const same: Record<string, string> = {
    "a component with a setup script, a template and a scoped style": `
      <script :setup="{ name = 'x' }">let count = 0</script>
      <div class="card" :title="name"><span>{{ count }}</span> <b>bold</b>  text</div>
      <style scoped>.card { color: red } .card > span { color: blue }</style>`,
    "named templates, each its own component": `
      <ul><Row :each="item in items" :item="item"></Row></ul>
      <template name="Row"><li>{{ item }}</li><style scoped>li { color: red }</style></template>
      <template name="Empty"><p>none</p></template>`,
    "a nameless template and a bad name": `<div></div><template><p>a</p></template><template name="row"><p>b</p></template>`,
    "references in text and attributes": `<p title="&lt;a&gt; &amp; &quot;b&quot; &copy=1 &copy 2">1 &lt; 2 &amp;&amp; &nbsp;&hellip;&#169;&#x41; &ampfoo &notareference</p>`,
    "a lone <": `<p>a < b and a <3 and <-</p>`,
    "comments split text": `<p>{{ a }}<!-- x -->{{ b }}<!-->{{ c }}<!--->{{ d }}<!---->e</p>`,
    "raw text and escapable raw text": `<div><style>a > b { content: "&amp;" }</style><textarea>&lt;b&gt; <i>no</i></textarea><title>a &amp; b</title><xmp><b></xmp></div><script>if (a < b && c) x = "</div>"</script>`,
    "the newline after <pre> and <textarea>": `<pre>\nkept\n</pre><pre>\n\ntwo</pre><textarea>\nvalue</textarea><listing>\nx</listing>`,
    "CRLF and CR": "<p :if=\"a\r\n&& b\">one\r\ntwo\rthree</p>",
    "void elements and self-closing components": `<p><input :value="a" :value="b"><br><img src="x"> <Card :x="1" /> <hr-like></hr-like></p>`,
    "uppercase tags and attributes": `<DIV CLASS="a" Data-X="b"><SPAN>x</SPAN></DIV>`,
    "a proper table": `<table><caption>c</caption><colgroup><col span="2"></colgroup><thead><tr><th>h</th></tr></thead>
      <tbody> <tr :each="row in rows"><td>{{ row }}</td></tr> </tbody><tfoot><tr><td>f</td></tr></tfoot></table>`,
    "lists, definitions and options, closed": `<ul><li>a <ul><li>b</li></ul></li><li>c</li></ul><dl><dt>t</dt><dd>d</dd></dl><datalist><option>x</option></datalist>`,
    "svg with its case tables": `<svg viewbox="0 0 10 10" preserveAspectRatio="none"><defs><linearGradient id="g" gradientUnits="userSpaceOnUse"><stop offset="0"/></linearGradient><clipPath id="c"><path d="M0 0"/></clipPath></defs><feGaussianBlur stdDeviation="2"/><title>t &amp; u</title><circle :r="r" xlink:href="#x"/><style>.a { fill: red }</style></svg>`,
    "a template inside the markup": `<div><template :if="a"><p>{{ a }}</p></template><template :else><p>b</p></template></div>`,
    "attributes with = and odd quoting": `<a =x b='1' c=2 d e = "3" f="4"g="5">x</a>`,
    "a spread and a camelCase prop": `<Card ...user :userName="name" @someEvent="go()"></Card>`,
  }
  Object.entries(same).forEach(([name, source]) => {
    it(`reads ${name} as the runtime does`, () => {
      expect(compare(source)).toBe("parsed")
    })
  })

  const giveUp: Record<string, string> = {
    "an implied end tag (<p> then <div>)": `<p>a<div>b</div></p>`,
    "<li> in an open <li>": `<ul><li>a<li>b</li></li></ul>`,
    "<li> in a <span> in an <li>": `<ul><li><span><li>x</li></span></li></ul>`,
    "<dd> after an open <dt>": `<dl><dt>a<dd>b</dd></dt></dl>`,
    "an end tag for something else": `<div><span></div></span>`,
    "a stray end tag": `<div></div></span>`,
    "an element never closed": `<div><span>x</span>`,
    "<tr> straight in <table> (a <tbody> is inserted)": `<table><tr><td>x</td></tr></table>`,
    "text in a table (moved out of it)": `<table>x<tbody></tbody></table>`,
    "an element in a table (moved out of it)": `<table><div></div></table>`,
    "<td> outside a row": `<div><td>x</td></div>`,
    "a table part at the top level": `<tr><td>x</td></tr>`,
    "a <template> in a table": `<table><tbody><template :each="r in rows"><tr></tr></template></tbody></table>`,
    "<select>": `<select><option>a</option></select>`,
    "<option> in an open <option>": `<datalist><option>a<option>b</option></option></datalist>`,
    "nested <a>": `<a><a>x</a></a>`,
    "nested <button>": `<button><button>x</button></button>`,
    "nested <form>": `<form><div><form></form></div></form>`,
    "a heading in a heading": `<h1><h2>x</h2></h1>`,
    "<math>": `<math><mi>x</mi></math>`,
    "<foreignObject>": `<svg><foreignObject><div></div></foreignObject></svg>`,
    "an HTML element breaking out of <svg>": `<svg><div></div></svg>`,
    "an element in an SVG <title>": `<svg><title><tspan></tspan></title></svg>`,
    "a named reference outside the tables": `<p>&hearts;</p>`,
    "a named reference the tables would read wrongly": `<p>&notin;</p>`,
    "a C1 numeric reference (remapped)": `<p>&#128;</p>`,
    "a NUL reference": `<p>&#0;</p>`,
    "a NUL character": "<p>a\u0000b</p>",
    "a doctype": `<!doctype html><div></div>`,
    "CDATA": `<svg><![CDATA[x]]></svg>`,
    "an unclosed comment": `<div></div><!-- x`,
    "a comment closed by --!>": `<div><!-- x --!> y --></div>`,
    "<!-- inside a script": `<script>x = "<!--"</script>`,
    "an unclosed script": `<script>let x`,
    "an end tag with attributes": `<div></div title=">">`,
    "a void element's end tag": `<p><br></br></p>`,
    "a non-ASCII tag name": `<dív></dív>`,
    "a reference to a newline right after <pre>": `<pre>&#10;x</pre>`,
    "a named newline right after <textarea>": `<textarea>&NewLine;x</textarea>`,
    "<noscript>": `<noscript><p>x</p></noscript>`,
    "a start tag cut off": `<div class="a`,
    "the document's own tags": `<body><div></div></body>`,
  }
  Object.entries(giveUp).forEach(([name, source]) => {
    it(`gives up on ${name}`, () => {
      const read = readComponent(source)
      expect("reason" in read && read.reason).toBeTruthy()
    })
  })

  it("says why it gave up", () => {
    expect(readComponent(`<p>a<div>b</div></p>`)).toEqual({ reason: "<div> inside an open <p> (the parser closes the <p>)" })
  })

  it("hashes the file's own scope as the runtime does", () => {
    const source = `<p class="a">x</p><style scoped>.a { color: red }</style>`
    const runtime = new Component79(source) as any
    const built = Component79.parsed(parseComponent(source)!) as any
    expect(built.template[0].attrs["data-jq79"]).toBe(runtime.template[0].attrs["data-jq79"])
  })
})

describe("Component79.parsed", () => {
  it("renders what the source renders", () => {
    const source = `<script :setup>let n = 2</script><ul><li :each="i in [1, 2]">{{ i * n }}</li></ul><Item></Item><template name="Item"><b>item</b></template>`
    const a = document.createElement("div")
    const b = document.createElement("div")
    new Component79(source).mount(a)
    Component79.parsed(parseComponent(source)!).mount(b)
    expect(b.innerHTML.replace(/data-jq79="[^"]*"/g, "")).toBe(a.innerHTML.replace(/data-jq79="[^"]*"/g, ""))
    expect(b.textContent).toContain("24")
    expect(b.textContent).toContain("item")
  })

  it("survives a round trip through JSON, as a build ships it", () => {
    const source = `<p :class.on="on">{{ text }}</p><style scoped>p { color: red }</style>`
    const file = JSON.parse(JSON.stringify(parseComponent(source)))
    expect(partsOf(Component79.parsed(file))).toEqual(partsOf(new Component79(source)))
  })
})
