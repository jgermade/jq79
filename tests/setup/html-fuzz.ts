// random markup for fuzzing the strict reader (tests/strictHtmlFuzz.test.ts,
// and scripts/check-strict-html.mjs, which holds it against a real browser):
// `generate` builds it from the parser's sharp edges, `generateValid` by the
// content model with now and then one thing broken. Seeded, so a case has a name

export const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const TAGS = [
  "div", "p", "span", "b", "i", "a", "li", "ul", "ol", "dl", "dt", "dd", "table", "tbody", "thead", "tr", "td", "th",
  "caption", "colgroup", "col", "select", "option", "optgroup", "datalist", "button", "form", "h1", "h2", "pre",
  "textarea", "title", "style", "script", "template", "svg", "path", "g", "clipPath", "linearGradient",
  "foreignObject", "desc", "math", "mi", "br", "img", "input", "hr", "nobr", "xmp", "iframe", "ruby", "rt", "section",
  "label", "Card", "font", "listing", "noscript", "image", "html", "body",
]
const ATTRS = [`class="a"`, `:if="x &amp;&amp; y"`, `viewBox="0 0 1 1"`, `@click="go()"`, `title="&copy=1 &notin; &hearts;"`,
  `data-x`, `:userName="n"`, `color="red"`, `name="Row"`, `href=x/`, `id='q'`, `stdDeviation="2"`]
const TEXTS = ["text", " ", "\n", "&amp;", "&nbsp;", "&hearts;", "&#10;", "&#128;", "&copy", "a < b", "{{ v }}", "&notin;", "<!-- c -->", "\r\n"]

export const generate = (next: () => number): string => {
  const pick = <T,>(list: T[]) => list[Math.floor(next() * list.length)]
  const element = (depth: number): string => {
    const tag = pick(TAGS)
    const attrs = next() < 0.5 ? " " + pick(ATTRS) : ""
    if (next() < 0.08) return `<${tag}${attrs}/>`
    let inner = ""
    const count = depth > 3 ? 0 : Math.floor(next() * 4)
    for (let i = 0; i < count; i++) inner += next() < 0.6 ? element(depth + 1) : pick(TEXTS)
    const close = next()
    // mostly well-formed, sometimes not: the strict reading must notice
    if (close < 0.85) return `<${tag}${attrs}>${inner}</${tag}>`
    if (close < 0.93) return `<${tag}${attrs}>${inner}`
    return `<${tag}${attrs}>${inner}</${pick(TAGS)}>`
  }
  let out = ""
  const count = 1 + Math.floor(next() * 3)
  for (let i = 0; i < count; i++) out += element(0)
  return out
}

// well-formed markup by the content model - what components are made of - with
// now and then one thing broken, so the paths that do build a tree are the
// ones exercised: tables, svg, lists, raw text, templates
export const generateValid = (next: () => number): string => {
  const pick = <T,>(list: T[]) => list[Math.floor(next() * list.length)]
  const attrs = () => (next() < 0.5 ? " " + pick(ATTRS) : "")
  const text = () => pick(["x", " ", "\n", "&amp; &lt;", "&nbsp;", "{{ v }}", "a < b", "&copy 1", "&#169;", "<!-- c -->"])
  const repeat = (n: number, make: () => string) => Array.from({ length: Math.floor(next() * n) }, make).join("")
  const phrasing = (depth: number): string =>
    depth > 2 ? text() : pick([
      () => text(),
      () => `<span${attrs()}>${repeat(3, () => phrasing(depth + 1))}</span>`,
      () => `<b>${repeat(3, () => phrasing(depth + 1))}</b>`,
      () => `<br>`,
      () => `<img src="x"${attrs()}>`,
      () => `<input${attrs()}>`,
      () => `<Card${attrs()} />`,
    ])()
  const svg = (depth: number): string =>
    depth > 2 ? `<path d="M0 0"/>` : pick([
      () => `<g${attrs()}>${repeat(3, () => svg(depth + 1))}</g>`,
      () => `<path d="M0 0"${attrs()}/>`,
      () => `<clipPath id="c"><rect width="1"></rect></clipPath>`,
      () => `<linearGradient gradientUnits="x"><stop offset="0"/></linearGradient>`,
      () => `<title>${text()}</title>`,
      () => `<desc>d</desc>`,
      () => `<feGaussianBlur stdDeviation="1"/>`,
      () => `<style>.a { fill: red }</style>`,
    ])()
  const cell = () => `<td${attrs()}>${repeat(3, () => flow(3))}</td>`
  const table = () =>
    `<table${attrs()}>${next() < 0.3 ? "<caption>c</caption>" : ""}${next() < 0.3 ? '<colgroup><col span="2"></colgroup>' : ""}` +
    `${next() < 0.4 ? "<thead><tr><th>h</th></tr></thead>" : ""}<tbody> ${repeat(3, () => `<tr${attrs()}>${repeat(3, cell)}</tr> `)}</tbody></table>`
  const flow = (depth: number): string =>
    depth > 3 ? phrasing(depth) : pick([
      () => phrasing(depth),
      () => `<div${attrs()}>${repeat(4, () => flow(depth + 1))}</div>`,
      () => `<p${attrs()}>${repeat(3, () => phrasing(depth + 1))}</p>`,
      () => `<ul>${repeat(4, () => `<li${attrs()}>${repeat(3, () => flow(depth + 1))}</li>`)}</ul>`,
      () => `<dl><dt>t</dt><dd>${repeat(3, () => flow(depth + 1))}</dd></dl>`,
      () => table(),
      () => `<svg viewBox="0 0 1 1"${attrs()}>${repeat(4, () => svg(1))}</svg>`,
      () => `<pre>${pick(["\n", ""])}${text()}</pre>`,
      () => `<textarea>${pick(["\n", ""])}${text()} <b></textarea>`,
      () => `<template :if="x">${repeat(3, () => flow(depth + 1))}</template>`,
      () => `<template is="slot.a">${repeat(3, () => flow(depth + 1))}</template>`,
      () => `<template is="Row" :each="x in xs">${repeat(3, () => flow(depth + 1))}</template>`,
      () => `<button${attrs()}>${repeat(2, () => phrasing(depth + 1))}</button>`,
      () => `<a href="x">${repeat(2, () => phrasing(depth + 1))}</a>`,
      () => `<h2>${repeat(2, () => phrasing(depth + 1))}</h2>`,
    ])()
  let out = repeat(3, () => flow(0)) + (next() < 0.3 ? "<style scoped>.a { color: red }</style>" : "")
  // break one thing, now and then
  if (next() < 0.2 && out.includes("</")) {
    const at = out.lastIndexOf("</", Math.floor(next() * out.length))
    if (at > 0) out = out.slice(0, at) + out.slice(out.indexOf(">", at) + 1)
  }
  return out
}

// a case by its seed: odd seeds are random, even ones well-formed
export const fuzzCase = (seed: number): string => {
  const next = random(seed)
  return seed % 2 ? generate(next) : generateValid(next)
}
