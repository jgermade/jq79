// ---------------------------------------------------------------------------
// a component file, read exactly as the HTML parser reads it - or not at all
//
// The runtime reads a component with DOMParser (parseFile, in jq79.ts). A build
// can do that reading once, in node, and ship the result: Component79.parsed()
// then skips the parse on the page (RECORD/2026-12-02.parsed-components-in-builds.md).
// That is only sound if node builds *the tree the browser builds*, and a
// conforming HTML parser is most of a browser. So this one is strict: it builds
// the tree only where the HTML parser does nothing but the obvious - every
// element closed by its own end tag, in order, in a place the content model
// allows - and gives up on anything the parser would fix up: an implied end
// tag, a <tbody> it would insert, text it would move out of a table, a
// reference it can't decode. Giving up costs that file its head start (it ships
// as source, as before); building a different tree would cost a wrong render.
//
// It follows the parser in what it does accept: the input stream's newlines,
// character references (with html.ts's tables, and only the references they
// hold), raw text and escapable raw text, the newline dropped after <pre>,
// <listing> and <textarea>, comments splitting text, ASCII-only lowercasing,
// and SVG - its namespace, the tag and attribute case tables, `/>` closing an
// element, <desc>/<title> holding text.
//
// tests/strictHtml.test.ts holds it against the runtime's own parse, file by
// file: each result is null or the same tree.
// ---------------------------------------------------------------------------

import { CHARACTER_REFERENCE_RE, decodeReference, isKnownReference } from "./html"
import { COMPONENT_TAG_ATTR, prepareSource, resolveStandIn, scopeHash, type ParsedComponent, type ParsedFile, type TemplateNode } from "./source"

const SVG_NS = "http://www.w3.org/2000/svg"

// the five characters HTML calls whitespace - not JavaScript's \s, which also
// takes \v and every Unicode space, none of which end a tag name
const WHITESPACE = new Set(["\t", "\n", "\f", "\r", " "])
const isWhitespace = (char: string | undefined) => char !== undefined && WHITESPACE.has(char)
const isAsciiLetter = (char: string | undefined) => char !== undefined && /^[A-Za-z]$/.test(char)
const ONLY_WHITESPACE_RE = /^[\t\n\f\r ]*$/

// what the parser inserts and pops at once, whatever follows
const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
])
const RAW_TEXT_TAGS = new Set(["script", "style", "xmp", "iframe", "noembed", "noframes"])
const ESCAPABLE_RAW_TEXT_TAGS = new Set(["textarea", "title"])
// the parser drops a newline right after these start tags
const LEADING_NEWLINE_TAGS = new Set(["pre", "listing", "textarea"])

// start tags whose handling isn't "insert it here", or that no component needs
// badly enough to follow the parser into: the document's own structure, the
// legacy and the obsolete, <noscript> (DOMParser parses it with scripting off),
// <select> (its parsing is changing in browsers, for customizable select),
// MathML, and ruby's implied end tags
const GIVE_UP_TAGS = new Set([
  "html", "head", "body", "frameset", "frame", "image", "isindex", "keygen", "basefont", "bgsound",
  "noscript", "plaintext", "select", "math", "rb", "rp", "rt", "rtc",
])

// the start tags that close an open <p> (in button scope) before they insert
const CLOSES_P = new Set([
  "address", "article", "aside", "blockquote", "center", "details", "dialog", "dir", "div", "dl", "fieldset",
  "figcaption", "figure", "footer", "header", "hgroup", "main", "menu", "nav", "ol", "p", "search", "section",
  "summary", "ul", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "listing", "form", "li", "dd", "dt", "plaintext",
  "table", "hr", "xmp",
])
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"])

// where a <p> stops being "in button scope"
const BUTTON_SCOPE = new Set(["applet", "caption", "html", "table", "td", "th", "marquee", "object", "template", "button"])

// the parser's "special" elements: where the search for an <li> (or <dd>/<dt>)
// to close stops
const SPECIAL = new Set([
  "address", "applet", "area", "article", "aside", "base", "basefont", "bgsound", "blockquote", "body", "br",
  "button", "caption", "center", "col", "colgroup", "dd", "details", "dir", "div", "dl", "dt", "embed",
  "fieldset", "figcaption", "figure", "footer", "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6",
  "head", "header", "hgroup", "hr", "html", "iframe", "img", "input", "keygen", "li", "link", "listing", "main",
  "marquee", "menu", "meta", "nav", "noembed", "noframes", "noscript", "object", "ol", "p", "param",
  "plaintext", "pre", "script", "search", "section", "select", "source", "style", "summary", "table", "tbody",
  "td", "template", "textarea", "tfoot", "th", "thead", "title", "tr", "track", "ul", "wbr", "xmp",
])

// a table's parts, and the one parent each may have here. Anywhere else the
// parser inserts what's missing (<tbody>, <colgroup>) or ignores the tag
const TABLE_PARENTS: Record<string, string[]> = {
  caption: ["table"], colgroup: ["table"], thead: ["table"], tbody: ["table"], tfoot: ["table"],
  tr: ["thead", "tbody", "tfoot"], td: ["tr"], th: ["tr"], col: ["colgroup"],
}
// inside these, the parser moves what doesn't belong (foster parenting)
const TABLE_CONTEXT = new Set(["table", "thead", "tbody", "tfoot", "tr", "colgroup"])

// inside <svg>, these start tags end the SVG (the parser pops out of it)
const SVG_BREAKOUT = new Set([
  "b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt", "em", "embed",
  "h1", "h2", "h3", "h4", "h5", "h6", "head", "hr", "i", "img", "li", "listing", "menu", "meta", "nobr",
  "ol", "p", "pre", "ruby", "s", "small", "span", "strong", "strike", "sub", "sup", "table", "tt", "u",
  "ul", "var",
])

// the HTML standard's case tables for SVG: a tag or attribute name, lowercased
// by the tokenizer, gets its SVG spelling back
const SVG_TAG_CASE = Object.fromEntries([
  "altGlyph", "altGlyphDef", "altGlyphItem", "animateColor", "animateMotion", "animateTransform", "clipPath",
  "feBlend", "feColorMatrix", "feComponentTransfer", "feComposite", "feConvolveMatrix", "feDiffuseLighting",
  "feDisplacementMap", "feDistantLight", "feDropShadow", "feFlood", "feFuncA", "feFuncB", "feFuncG", "feFuncR",
  "feGaussianBlur", "feImage", "feMerge", "feMergeNode", "feMorphology", "feOffset", "fePointLight",
  "feSpecularLighting", "feSpotLight", "feTile", "feTurbulence", "foreignObject", "glyphRef", "linearGradient",
  "radialGradient", "textPath",
].map(name => [name.toLowerCase(), name]))
const SVG_ATTRIBUTE_CASE = Object.fromEntries([
  "attributeName", "attributeType", "baseFrequency", "baseProfile", "calcMode", "clipPathUnits", "diffuseConstant",
  "edgeMode", "filterUnits", "glyphRef", "gradientTransform", "gradientUnits", "kernelMatrix", "kernelUnitLength",
  "keyPoints", "keySplines", "keyTimes", "lengthAdjust", "limitingConeAngle", "markerHeight", "markerUnits",
  "markerWidth", "maskContentUnits", "maskUnits", "numOctaves", "pathLength", "patternContentUnits",
  "patternTransform", "patternUnits", "pointsAtX", "pointsAtY", "pointsAtZ", "preserveAlpha",
  "preserveAspectRatio", "primitiveUnits", "refX", "refY", "repeatCount", "repeatDur", "requiredExtensions",
  "requiredFeatures", "specularConstant", "specularExponent", "spreadMethod", "startOffset", "stdDeviation",
  "stitchTiles", "surfaceScale", "systemLanguage", "tableValues", "targetX", "targetY", "textLength", "viewBox",
  "viewTarget", "xChannelSelector", "yChannelSelector", "zoomAndPan",
].map(name => [name.toLowerCase(), name]))

class GiveUp extends Error {}
const giveUp = (reason: string): never => {
  throw new GiveUp(reason)
}

// ASCII only: the tokenizer lowercases A-Z and nothing else, and a name with
// anything beyond ASCII in it is not one a component needs
const lowerName = (name: string): string => {
  if (/[^\x21-\x7e]/.test(name)) giveUp(`a name with a character the tokenizer treats specially: ${JSON.stringify(name)}`)
  return name.replace(/[A-Z]/g, char => char.toLowerCase())
}

// a code point a numeric reference may name with no fixing up: not NUL, not a
// surrogate or out of range, not one the parser remaps (C1) or reports as a
// control or a noncharacter
const plainCodePoint = (code: number): boolean =>
  code > 0 && code <= 0x10ffff &&
  !(code >= 0xd800 && code <= 0xdfff) &&
  !(code >= 0x80 && code <= 0x9f) &&
  !(code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0c) &&
  code !== 0x0d && code !== 0x7f &&
  !(code >= 0xfdd0 && code <= 0xfdef) && (code & 0xfffe) !== 0xfffe

// references decoded as the parser decodes them - or a give-up, for one these
// tables don't hold (the parser's has two thousand; `&notin;` must not come out
// as `¬in;`) or a numeric one the parser would fix up
const decode = (text: string, inAttribute: boolean): string => {
  if (!text.includes("&")) return text
  return text.replace(CHARACTER_REFERENCE_RE, (whole: string, ref: string, offset: number) => {
    if (ref[0] === "#") {
      const hex = ref[1] === "x" || ref[1] === "X"
      const code = parseInt(ref.slice(hex ? 2 : 1).replace(/;$/, ""), hex ? 16 : 10)
      if (!plainCodePoint(code)) giveUp(`a numeric reference the parser fixes up: ${whole}`)
    } else if (ref.endsWith(";") && !isKnownReference(ref.slice(0, -1))) {
      giveUp(`a named reference outside the known tables: ${whole}`)
    }
    return decodeReference(text, whole, ref, offset, inAttribute)
  })
}

type BuildNode = {
  tag: string
  attrs: Record<string, string>
  ns?: string
  // a comment is a node in the DOM: the texts on either side of it stay two
  children: (BuildNode | string | null)[]
}

type Frame = {
  // the name as the tokenizer gave it (lowercase), which is what end tags match
  name: string
  svg: boolean
  node: BuildNode
}

const finish = (node: BuildNode): TemplateNode => {
  const { [COMPONENT_TAG_ATTR]: component, ...attrs } = node.attrs
  return resolveStandIn({
    tag: node.tag,
    attrs,
    ...(component === undefined ? {} : { component }),
    ...(node.ns ? { ns: node.ns } : {}),
    children: node.children.flatMap((child): (TemplateNode | string)[] =>
      child === null ? [] : typeof child === "string" ? (child ? [child] : []) : [finish(child)]
    ),
  })
}

type StartTag = { name: string; attrs: Record<string, string>; selfClosing: boolean; end: number }

// a start tag from `<` at `at`: its name, its attributes (first of two
// duplicates kept, values decoded) and where it ends - by the tokenizer's
// states, so a `>` inside a quoted value doesn't end it
const readStartTag = (src: string, at: number): StartTag => {
  let i = at + 1
  let rawName = ""
  while (i < src.length && !isWhitespace(src[i]) && src[i] !== "/" && src[i] !== ">") rawName += src[i++]
  const name = lowerName(rawName)
  const attrs: Record<string, string> = {}
  let selfClosing = false
  for (;;) {
    while (isWhitespace(src[i])) i++
    const char = src[i]
    if (char === undefined) return giveUp("a start tag cut off by the end of the file")
    if (char === ">") return { name, attrs, selfClosing, end: i + 1 }
    if (char === "/") {
      if (src[i + 1] === ">") return { name, attrs, selfClosing: true, end: i + 2 }
      i++
      continue
    }
    // an attribute name may start with `=`; after that it runs to whitespace,
    // `/`, `>` or `=`
    let rawAttr = src[i++]
    while (i < src.length && !isWhitespace(src[i]) && src[i] !== "/" && src[i] !== ">" && src[i] !== "=") rawAttr += src[i++]
    const attrName = lowerName(rawAttr)
    let value = ""
    let j = i
    while (isWhitespace(src[j])) j++
    if (src[j] === "=") {
      i = j + 1
      while (isWhitespace(src[i])) i++
      const quote = src[i]
      if (quote === "\"" || quote === "'") {
        const close = src.indexOf(quote, i + 1)
        if (close === -1) return giveUp("an attribute value cut off by the end of the file")
        value = src.slice(i + 1, close)
        i = close + 1
      } else if (quote !== ">") {
        const start = i
        while (i < src.length && !isWhitespace(src[i]) && src[i] !== ">") i++
        value = src.slice(start, i)
      }
      value = decode(value, true)
    }
    if (!(attrName in attrs)) attrs[attrName] = value
  }
}

// the text of a raw text element, up to its own end tag - which must be just
// that, `</name>` with nothing but whitespace before its `>`
const readRawText = (src: string, at: number, name: string): { text: string; end: number } => {
  const re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi")
  re.lastIndex = at
  const match = re.exec(src)
  if (!match) return giveUp(`<${name}> not closed`)
  const text = src.slice(at, match.index)
  // a <script>'s text has escape states of its own (`<!--` in a script)
  if (name === "script" && text.includes("<!--")) giveUp("`<!--` inside a <script>")
  let end = match.index + match[0].length
  while (isWhitespace(src[end])) end++
  if (src[end] !== ">") giveUp(`an end tag with something in it: </${name}…>`)
  return { text, end: end + 1 }
}

type Read = { file: ParsedFile } | { reason: string }

// the file, as the runtime's parseFile would read it - or why not
export const readComponent = (source: string): Read => {
  try {
    return { file: build(source) }
  } catch (error) {
    if (error instanceof GiveUp) return { reason: error.message }
    throw error
  }
}

// the file as ParsedFile, or null where only the browser's parser can say
export const parseComponent = (source: string): ParsedFile | null => {
  const read = readComponent(source)
  return "file" in read ? read.file : null
}

const build = (source: string): ParsedFile => {
  // the input stream: newlines normalized. A NUL is a parse error with
  // per-state handling, and nothing a component writes
  const src = prepareSource(source).replace(/\r\n?/g, "\n")
  if (src.includes("\0")) giveUp("a NUL character")

  const root: BuildNode = { tag: "#root", attrs: {}, children: [] }
  const stack: Frame[] = [{ name: "#root", svg: false, node: root }]
  const current = () => stack[stack.length - 1]

  // a top-level <template>'s content, by its node: hashed for its scope
  const templateStart = new Map<BuildNode, number>()
  const templateSource = new Map<BuildNode, string>()

  const appendText = (text: string) => {
    if (!text) return
    const frame = current()
    if (!frame.svg && TABLE_CONTEXT.has(frame.name) && !ONLY_WHITESPACE_RE.test(text)) {
      giveUp(`text inside a <${frame.name}> (the parser moves it out of the table)`)
    }
    const children = frame.node.children
    const last = children[children.length - 1]
    if (typeof last === "string") children[children.length - 1] = last + text
    else children.push(text)
  }

  const onStack = (name: string) => stack.some(frame => !frame.svg && frame.name === name)

  const pInButtonScope = (): boolean => {
    for (let depth = stack.length - 1; depth > 0; depth--) {
      const frame = stack[depth]
      if (frame.svg) {
        if (["foreignobject", "desc", "title"].includes(frame.name)) return false
        continue
      }
      if (frame.name === "p") return true
      if (BUTTON_SCOPE.has(frame.name)) return false
    }
    return false
  }

  // what an <li> (or <dd>/<dt>) start tag would close: walking up, one of
  // `closes` before any special element other than address, div and p
  const closesListItem = (closes: string[]): boolean => {
    for (let depth = stack.length - 1; depth > 0; depth--) {
      const frame = stack[depth]
      if (frame.svg) return false
      if (closes.includes(frame.name)) return true
      if (SPECIAL.has(frame.name) && !["address", "div", "p"].includes(frame.name)) return false
    }
    return false
  }

  const insert = (node: BuildNode) => current().node.children.push(node)

  const startSvg = (tag: StartTag) => {
    const frame = current()
    if (!frame.svg && TABLE_CONTEXT.has(frame.name)) giveUp(`<${tag.name}> inside <${frame.name}> (the parser moves it out of the table)`)
    if (frame.svg && (frame.name === "desc" || frame.name === "title")) giveUp(`<${tag.name}> inside an SVG <${frame.name}>`)
    if (frame.svg && (SVG_BREAKOUT.has(tag.name) || (tag.name === "font" && ["color", "face", "size"].some(a => a in tag.attrs)))) {
      giveUp(`<${tag.name}> inside <svg> (the parser ends the SVG there)`)
    }
    if (tag.name === "foreignobject" || tag.name === "math") giveUp(`<${tag.name}> inside <svg>`)
    const attrs = Object.fromEntries(Object.entries(tag.attrs).map(([name, value]) => [SVG_ATTRIBUTE_CASE[name] ?? name, value]))
    const node: BuildNode = { tag: SVG_TAG_CASE[tag.name] ?? tag.name, attrs, ns: SVG_NS, children: [] }
    insert(node)
    if (!tag.selfClosing) stack.push({ name: tag.name, svg: true, node })
  }

  const startHtml = (tag: StartTag) => {
    const { name } = tag
    const frame = current()
    if (GIVE_UP_TAGS.has(name)) giveUp(`<${name}>`)
    const parents = TABLE_PARENTS[name]
    if (parents && (frame.svg || !parents.includes(frame.name))) giveUp(`<${name}> inside <${frame.name}>`)
    if (!frame.svg && TABLE_CONTEXT.has(frame.name) && !parents?.includes(frame.name)) {
      const inHead = frame.name !== "colgroup" && (name === "script" || name === "style")
      if (!inHead) giveUp(`<${name}> inside <${frame.name}> (the parser moves it out of the table)`)
    }
    if (CLOSES_P.has(name) && pInButtonScope()) giveUp(`<${name}> inside an open <p> (the parser closes the <p>)`)
    if (HEADINGS.has(name) && HEADINGS.has(frame.name)) giveUp(`<${name}> inside <${frame.name}>`)
    if (name === "li" && closesListItem(["li"])) giveUp("<li> inside an open <li>")
    if ((name === "dd" || name === "dt") && closesListItem(["dd", "dt"])) giveUp(`<${name}> inside an open <dd>/<dt>`)
    if (["a", "button", "nobr", "form"].includes(name) && onStack(name)) giveUp(`<${name}> inside <${name}>`)
    if ((name === "option" || name === "optgroup") && frame.name === "option") giveUp(`<${name}> inside <option>`)

    const node: BuildNode = { tag: name, attrs: tag.attrs, children: [] }
    insert(node)
    if (VOID_TAGS.has(name)) return
    stack.push({ name, svg: false, node })
  }

  const end = (rawName: string) => {
    const name = lowerName(rawName)
    if (VOID_TAGS.has(name)) giveUp(`an end tag for a void element: </${name}>`)
    const frame = current()
    if (stack.length === 1 || frame.name !== name) giveUp(`</${name}> where <${frame.name}> is open`)
    stack.pop()
  }

  let at = 0
  while (at < src.length) {
    const lt = src.indexOf("<", at)
    if (lt === -1) {
      appendText(decode(src.slice(at), false))
      break
    }
    appendText(decode(src.slice(at, lt), false))
    at = lt

    if (src.startsWith("<!--", at)) {
      current().node.children.push(null)
      if (src.startsWith(">", at + 4)) at += 5
      else if (src.startsWith("->", at + 4)) at += 6
      else {
        const close = src.indexOf("-->", at + 4)
        const bang = src.indexOf("--!>", at + 4)
        if (close === -1) giveUp("a comment not closed")
        if (bang !== -1 && bang < close) giveUp("a comment closed by `--!>`")
        at = close + 3
      }
      continue
    }
    const next = src[at + 1]
    if (next === "!" || next === "?") giveUp(`markup the parser reads as a bogus comment, a doctype or CDATA: ${src.slice(at, at + 9)}`)

    if (next === "/") {
      if (!isAsciiLetter(src[at + 2])) giveUp("`</` not followed by a tag name")
      let i = at + 2
      let rawName = ""
      while (i < src.length && !isWhitespace(src[i]) && src[i] !== "/" && src[i] !== ">") rawName += src[i++]
      while (isWhitespace(src[i])) i++
      if (src[i] !== ">") giveUp(`an end tag with something in it: </${rawName}…>`)
      const frame = current()
      const name = lowerName(rawName)
      if (frame.name === "template" && name === "template" && stack.length === 2) templateSource.set(frame.node, src.slice(templateStart.get(frame.node), at))
      end(rawName)
      at = i + 1
      continue
    }

    if (!isAsciiLetter(next)) {
      appendText("<")
      at++
      continue
    }

    const tag = readStartTag(src, at)
    at = tag.end
    const frame = current()
    if (frame.svg || tag.name === "svg") {
      startSvg(tag)
      continue
    }
    startHtml(tag)
    const { name } = tag
    if (name === "template" && stack.length === 2) templateStart.set(current().node, at)
    if (LEADING_NEWLINE_TAGS.has(name)) {
      // the parser drops a newline *token*: a reference that decodes to one
      // would be dropped too, and that is not worth following
      if (src[at] === "&" && decode(src.slice(at, at + 32).split("<")[0], false).startsWith("\n")) {
        giveUp(`a reference to a newline right after <${name}>`)
      }
      if (src[at] === "\n") at++
    }
    if (RAW_TEXT_TAGS.has(name) || ESCAPABLE_RAW_TEXT_TAGS.has(name)) {
      const raw = readRawText(src, at, name)
      appendText(ESCAPABLE_RAW_TEXT_TAGS.has(name) ? decode(raw.text, false) : raw.text)
      stack.pop()
      at = raw.end
    }
  }

  if (stack.length > 1) giveUp(`<${current().name}> not closed at the end of the file`)

  // the file's own component: every top-level element but a <template>; each
  // <template> declares another, by its name. Text at the top level is not
  // read by the runtime either
  const elements = root.children.filter((child): child is BuildNode => child !== null && typeof child !== "string")
  const nodes: TemplateNode[] = []
  const templates: NonNullable<ParsedFile["templates"]> = []
  elements.forEach(node => {
    if (node.ns || node.tag !== "template") return void nodes.push(finish(node))
    const children = node.children.filter((child): child is BuildNode => child !== null && typeof child !== "string")
    const declared: ParsedComponent & { name: string | null } = {
      name: node.attrs.name ?? null,
      nodes: children.map(finish),
      // the runtime hashes the template's innerHTML, which node can't
      // reproduce; its source is as stable, and as distinct
      scope: scopeHash(templateSource.get(node) ?? ""),
    }
    templates.push(declared)
  })
  return { nodes, scope: scopeHash(source), ...(templates.length ? { templates } : {}) }
}
