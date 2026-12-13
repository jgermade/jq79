// the grammars these injections are written against are VS Code's own, so the
// tests tokenize with those - pinned to one release, downloaded once into
// test/.grammars/<tag>/ (gitignored) rather than vendored: they are ~1MB of
// JSON that is somebody else's to maintain. Bump VSCODE_TAG to test against a
// newer VS Code; a grammar change there that breaks an injection here is
// exactly what the tests are for
import { mkdir, stat, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const VSCODE_TAG = "1.139.1"

// scope name -> path inside microsoft/vscode
export const GRAMMARS = {
  "text.html.basic": "extensions/html/syntaxes/html.tmLanguage.json",
  "text.html.derivative": "extensions/html/syntaxes/html-derivative.tmLanguage.json",
  "source.js": "extensions/javascript/syntaxes/JavaScript.tmLanguage.json",
  "source.ts": "extensions/typescript-basics/syntaxes/TypeScript.tmLanguage.json",
  "source.css": "extensions/css/syntaxes/css.tmLanguage.json",
  "source.css.scss": "extensions/scss/syntaxes/scss.tmLanguage.json",
  "source.css.less": "extensions/less/syntaxes/less.tmLanguage.json",
}

export const grammarDir = join(dirname(fileURLToPath(import.meta.url)), ".grammars", VSCODE_TAG)

export const grammarPath = scopeName => join(grammarDir, `${scopeName}.json`)

const exists = path => stat(path).then(() => true, () => false)

// raw.githubusercontent.com answers a busy CI runner's address with 429 now and
// then (and a 5xx more rarely): wait as it asks - Retry-After, else 2s, 4s,
// 8s ... 64s, about two minutes in all - before calling the run failed. Anything else fails at once
//
// In CI the request carries the job's GITHUB_TOKEN: raw.githubusercontent.com
// rate-limits anonymous requests from runners' shared addresses much harder
// than authenticated ones, and retrying alone did not get through. A token
// that may not read microsoft/vscode (one scoped to other repositories)
// answers 401/403/404 - then the request goes anonymous, as it did before
let headers = process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}

const fetchRetrying = async (url, attempts = 7) => {
  for (let attempt = 1; ; attempt++) {
    let res = await fetch(url, { headers })
    if (headers.Authorization && [401, 403, 404].includes(res.status)) {
      headers = {}
      res = await fetch(url)
    }
    if (res.ok) return res
    const transient = res.status === 429 || res.status >= 500
    if (!transient || attempt === attempts) throw new Error(`${url}: ${res.status} ${res.statusText}`)
    const asked = Number(res.headers.get("retry-after"))
    const wait = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 60) * 1000 : 1000 * 2 ** attempt
    console.log(`${res.status} for ${url}, retrying in ${wait / 1000}s (${attempt}/${attempts - 1})`)
    await new Promise(resolve => setTimeout(resolve, wait))
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await mkdir(grammarDir, { recursive: true })
  for (const [scopeName, path] of Object.entries(GRAMMARS)) {
    const target = grammarPath(scopeName)
    if (await exists(target)) continue
    const url = `https://raw.githubusercontent.com/microsoft/vscode/${VSCODE_TAG}/${path}`
    const res = await fetchRetrying(url)
    await writeFile(target, await res.text())
    console.log(`fetched ${scopeName} (VS Code ${VSCODE_TAG})`)
  }
}
