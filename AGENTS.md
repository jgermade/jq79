# jq79

A mini reactive component library: single-file `.html` components, Svelte-style
setup scripts, fine-grained proxy reactivity. No compiler, no virtual DOM, no
dependencies — `new Component79(src)` parses and mounts at runtime.

Be concise in your answers. I prefer examples over long text.

The source is small enough to read in a sitting: [`src/jq79.ts`](src/jq79.ts) is
the core (parsing, rendering, components), with its leaf modules —
[`dom.ts`](src/dom.ts), [`reactive.ts`](src/reactive.ts),
[`transform.ts`](src/transform.ts), and [`source.ts`](src/source.ts), the half of
the core that reads a component as text (no DOM in it). A second entry,
[`precompile.ts`](src/precompile.ts) (`jq79/precompile`), shares `source.ts` and
[`html.ts`](src/html.ts) to find every function a component needs without
rendering it; it is what safe mode runs on, and it stays out of the runtime so
pages don't carry it. That entry also holds [`strict-html.ts`](src/strict-html.ts),
which reads a component exactly as the browser's parser would - or gives up - so
a build ships it parsed (`Component79.parsed`;
[RECORD/2026-12-02.parsed-components-in-builds.md](RECORD/2026-12-02.parsed-components-in-builds.md)).
`tests/strictHtml.test.ts` and its fuzzer hold it against the runtime's parse,
and `npm run check:strict-html` against a real browser. A third, [`sw.ts`](src/sw.ts), is safe mode's service
worker (`dist/jq79-sw.js`), which compiles components for a page with no
bundler. Read the code before changing it; it's shorter than the
docs.

`src/` is the library and nothing else — it ships to the browser. The build-time
tooling lives in [`dev/`](dev/), and runs on node: the
[Vite plugin](dev/vite.ts), the [dev server](dev/dev.ts) behind `npx jq79 dev`,
and its [CLI](dev/cli.ts). Nothing in `src/` may import from `dev/`.

[`editors/vscode/`](editors/vscode/) is a VS Code extension, a package of its
own with its own `npm test`: injection grammars that color `<script lang="ts">`,
`<style lang="scss">`, the HTML in `` Component79(`…`) ``, and the template
syntax as JS; and a language server ([Volar](https://volarjs.dev)) that checks a
component's scripts as the runtime compiles them, and its template's expressions
against the store those scripts build - in `.html` files, and in the
`` new Component79(`…`) `` literals of scripts and pages. The server imports
`src/transform.ts`, `src/source.ts` and `src/html.ts` (its decoding of
character references) to read a component, and holds every
component in `tutorial/` to checking clean - so a change to how the runtime reads
a script or evaluates a template can fail the extension's tests, and the fix
belongs in `editors/vscode/src/component.ts` (scripts) or `template.ts`
(templates). The tutorial's starting files are allowed exactly the errors their
exercise is about, listed in `test/check.mjs`. Which scripts count as TypeScript is the Vite
plugin's rule, copied, so a change to one belongs in the other. TypeScript and
Volar are the extension's dependencies and never the library's - which is why
the checker's command line is a package of its own, [`editors/check/`](editors/check/)
(`jq79-check`): the extension's `dist/check.mjs`, which reads a component with
the same generator and checks it with TypeScript 7 (the editor keeps Volar and
TypeScript 5.9; `npm test` runs the checks on both), released by the
*Release jq79-check* workflow. The extension itself is released by the
*Release VS Code extension* workflow, to the Marketplace and Open VSX. Its plan is
[RECORD/2026-09-28.an-editor-extension.md](RECORD/2026-09-28.an-editor-extension.md).

## Commands

```sh
npm test              # vitest + jsdom
npm run test:coverage # + coverage/ (the site's badge reads lines.pct)
npm run build         # tsup → dist/
npm run site.dev      # the site + tutorial on a watch loop → localhost:4179
npm run benchmark:ab -- --base main   # this branch vs a ref, on one machine
npm run benchmark:ab -- --flags       # one build against itself, cloneSkeletons off vs on
npm run benchmark:ab -- --flags scopedNames   # the same, for any Component79.debug flag
npm run benchmark:once                # a definition rendered ONCE: does it pay for its plan?
```

CI runs `npm test` and `npm run build` on every push/PR to `main`.

## Before you claim a change is faster

Measure two builds **on one machine, in one session, alternating between
them** - `npm run benchmark:ab -- --base <ref>`, or the *Benchmark* workflow,
which does the same on a runner: on every pull request that touches `src/`
(and on every push to one), against the branch it targets, posting one comment
it rewrites in place, plus the job summary, the job log and an artifact. It
never fails a build - a delta under the runner's noise is not a regression, and
the job is not qualified to tell them apart; it reports, you decide.

Its sibling job, *regression*, is the one that can fail: it measures the branch
against the **last released tag** and blocks the merge when an operation is at
least 10% slower. Four clauses keep it from blocking on a bad minute - slower
by more than the threshold, by more than that operation's own round-to-round
spread, in every round, and only on operations of at least 5ms - and anything
that trips all four is measured again, extra rounds of that operation alone,
before it counts. Tune with the `gate` input; `gate: 0` disables it.

Every delta comes with that noise beside it, and one smaller than the noise is
not a result. Neither is a single build measured against yesterday's numbers:
one build against itself has swung -23% to +50% on `create1k`, on the same
box, in the same hour - see
[RECORD/2026-08-23.where-the-create-time-goes.md](RECORD/2026-08-23.where-the-create-time-goes.md).

## Before you change the core

[`docs/development.md`](docs/development.md#load-bearing-invariants) spells out the
invariants that look like implementation details and are not. The short version:

- **The store never wraps a proxy.** `$reactive` wraps nested objects lazily on
  read, one cached proxy per raw object per store, unwrapping (`$toRaw`) at both
  ends. Wrapping eagerly — rewriting the object it was handed, as it used to —
  makes two stores over one object wrap each other's proxies until the tab
  freezes. This is a fix, not a style choice; don't "simplify" it back.
- **A proxy's identity is keyed to the object, not its path**, because `:each`
  diffs its items by reference. Key the cache by path and every reorder rebuilds
  the list.
- **A store nested in another store is bridged, not wrapped.** The holder
  subscribes to it and re-notifies its changes under the path it sits at — that's
  what makes a `$reactive` passed as a prop shared *state*, visible to every
  component that holds it. Wrapping it instead would bring the freeze back.
- **Top-level `let`/`const` in a setup script become reactive store variables.**
  An effect that reads *and* writes one wakes itself on repeat — but only from the
  second pass, so it renders fine and misbehaves later (the runtime cuts the loop
  at 100 rounds, with a console error). Timers, cached instances and other
  bookkeeping belong in a closure, where declarations stay plain JS.
- **`$:` effects run before the template exists.** Anything reaching for the DOM
  needs its first pass done by hand after `await $mounted()`.

## Docs

Written for users, but they're where the behaviour is specified:
[components](docs/components.md), [template syntax](docs/template-syntax.md),
[setup scripts](docs/setup-scripts.md), [reactive data](docs/reactive-data.md),
[DOM helpers](docs/dom-helpers.md), [Vite plugin](docs/vite-plugin.md),
[dev server](docs/dev-server.md), [Content Security Policy](docs/csp.md).

Docs and the site are generated from the repo's own sources
([`scripts/build-site.mjs`](scripts/build-site.mjs)) — edit the `.md`, not `site/`
(which is wiped on every build and gitignored). The landing page is
[`landing/index.html`](landing/index.html), written by hand and independent of
the README; its hero demo is [`landing/counter.html`](landing/counter.html).

## The tutorial

`/tutorial/` is itself a jq79 component that compiles whatever is in its editor
and mounts it in a shadow root. Adding an exercise is adding a folder under
`tutorial/` — see [docs/development.md](docs/development.md#the-tutorial).

Every exercise is a tested component ([`tests/tutorial.test.ts`](tests/tutorial.test.ts)):
each starting file must mount without throwing, and each solution must do what its
README claims. A library change that breaks an exercise fails the build — that's
deliberate, so fix the cause rather than the exercise.

## Plans

Design work that isn't code yet lives in [`RECORD/`](RECORD/), one file per
proposal, named `YYYY-MM-DD.<slug>.md` after the day it was written. Write the
plan there *before* touching `src/` — the reasoning is the point, and it's what a
future reader (or the next agent) needs in order to argue with the decision rather
than rediscover it. A plan states the problem, the proposal, what it costs, what
was rejected and why, and what's still open.

**`RECORD/` files are append-only.** Never edit or delete what's already in one,
even to fix something the file gets wrong. A plan is a record of what was believed
on a given day, and rewriting it erases the only evidence of how the thinking
moved. A superseded decision gets a new dated section appended to the bottom (or a
new file, if the whole proposal is being replaced) saying what changed and why.
The mistakes stay where they are, because the reason they were made is usually the
most useful thing in the file.
