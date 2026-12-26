// the reactive store ($reactive): proxy-based deep reactivity with
// dot-path dependency tracking, plus the effect-scope helper the renderer
// uses to tear down a subtree's bindings in one call

type ChangeListener = (value: any, dotKey: string) => void
type AnyChangeListener = (dotKey: string, value: any) => void
type ListenerOptions = { immediate?: boolean }
type Unsubscribe = () => void

export type EffectOptions = {
  // wake this effect for writes below its dependencies, not only on them
  deep?: boolean
  // internal: the extra stores this effect must also be registered with, so a
  // change in any of them wakes it (see ATTACH). Slot content is the only
  // thing that sets it, by way of createEffectScope - it is deliberately not
  // part of what this API tells users about
  alsoWakenBy?: Record<string, any>[]
}

export type ReactiveDeepData<T> = T & {
  $on: (dotKey: string, listener: ChangeListener, options?: ListenerOptions) => Unsubscribe
  $onAny: (listener: AnyChangeListener, options?: ListenerOptions) => Unsubscribe
  // runs `run` immediately, recording every dotKey it reads off this store, then
  // re-runs it whenever a changed dotKey overlaps one of those - see TrieNode.
  //
  // `deep` also wakes it for writes *below* what it read. It is for the one
  // shape the store cannot see into: an effect that hands a value to code
  // outside its view - a chart library, a canvas, a request - and so reads
  // nothing the proxy can record (see docs/reactive-data.md)
  $effect: (run: () => void, options?: EffectOptions) => Unsubscribe
  // drops this store's subscriptions to the stores nested inside it (see
  // bridge). A store that outlives the one holding it - the shared-state case -
  // would otherwise keep the dead holder's listeners on its own list forever
  $dispose: () => void
}

const getByPath = (obj: Record<string, any>, dotKey: string): any =>
  dotKey.split(".").reduce((acc, key) => (acc == null ? undefined : acc[key]), obj)

// what $raw marked: plain data the store holds as it is, unwrapped - so the
// same as a class instance, below. Keyed by the object itself, so the mark
// travels with it into every store it is handed to (a prop, a child's store)
const RAW_VALUES = new WeakSet<object>()

// holds `value` as plain data no store will ever wrap: reading it, or anything
// inside it, records no dependency and goes through no proxy, and changing it
// in place notifies nobody. What stays reactive is the variable or key holding
// it - assigning a new value there notifies, and the new value is held raw too
// when it replaces a raw one, so `data = data.map(...)` keeps the list raw.
// Svelte's $state.raw (RECORD/2026-11-17.closing-the-gap-with-svelte.md, D)
export const $raw = <T>(value: T): T => {
  const raw = $toRaw(value)
  if (raw !== null && typeof raw === "object" && !isStore(raw)) RAW_VALUES.add(raw as object)
  return raw
}

// only plain objects and arrays get deep-wrapped by the reactive store;
// class instances (Component79, Date, DOM nodes, ...) pass through untouched
// so their identity, prototypes and internals stay intact
const isPlainData = (value: object): boolean => {
  if (RAW_VALUES.has(value)) return false
  if (Array.isArray(value)) return true
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

const walkLeaves = (obj: Record<string, any>, path: string, visit: (dotKey: string, value: any) => void) => {
  Object.entries(obj).forEach(([key, value]) => {
    const dotKey = path ? `${path}.${key}` : key
    if (value && typeof value === "object" && isPlainData(value)) walkLeaves(value, dotKey, visit)
    else visit(dotKey, value)
  })
}

// Effect deps live in a trie keyed by path segment: a write walks down its own
// segments, so the nodes it passes through are its ancestors and the subtree it
// lands on is its descendants, with no comparison against unrelated effects.
// `own` holds effects depending on this node's exact path; `deep` holds the ones
// that want everything under it too (see the `deep` flag on $effect).
//
// Which of the two directions actually wakes an effect is the thing that makes
// this fast, and it is not symmetric - see effectsFor and
// RECORD/2026-08-23.narrow-the-wake-rule.md
//
// `children`/`own`/`deep` are allocated on first use and `parent`/`segment` let
// a removal walk back up without re-splitting the path: a 10,000-row table is
// ~40,000 nodes, and three eager allocations each (a Map and two Sets, almost
// all of them staying empty) cost more than the index saves
// The effects registered on one node, for one of the two channels. Almost every
// dep has exactly ONE effect - `rows.7.label` is read by one text binding and
// nothing else - so the first one lives in a slot of its own and a Set is
// allocated only for the rest. It is the mirror of what indexEffect does one
// layer up with soleDep/soleNode, and it is worth it because deleting an effect
// from a one-entry Set was 60% of disposing it
// (RECORD/2026-08-27.one-effect-per-node.md).
//
// TWO fields rather than one union, and that is the whole design: a field that
// holds either an Effect or a Set makes every read of it polymorphic, and these
// are read on the notify walk - the hot path of every write in the library. One
// field of one shape each keeps both reads monomorphic.
//
// No invariant that `one` fills before `many`: an effect removed from `one`
// leaves it null with `many` still populated, and nothing has to shuffle
type TrieNode = {
  children: Map<string, TrieNode> | null
  own: Effect | null
  ownMany: Set<Effect> | null
  deep: Effect | null
  deepMany: Set<Effect> | null
  parent: TrieNode | null
  segment: string
}

export const addOwn = (node: TrieNode, effect: Effect) => {
  if (node.own === null) node.own = effect
  else if (node.own !== effect) (node.ownMany ??= new Set()).add(effect)
}

export const addDeep = (node: TrieNode, effect: Effect) => {
  if (node.deep === null) node.deep = effect
  else if (node.deep !== effect) (node.deepMany ??= new Set()).add(effect)
}

// a node whose last effect leaves has to end up empty on both fields, or
// isEmptyNode stops pruning it and the trie grows over the dead rows
export const removeOwn = (node: TrieNode, effect: Effect) => {
  if (node.own === effect) node.own = null
  else if (node.ownMany?.delete(effect) && node.ownMany.size === 0) node.ownMany = null
}

export const removeDeep = (node: TrieNode, effect: Effect) => {
  if (node.deep === effect) node.deep = null
  else if (node.deepMany?.delete(effect) && node.deepMany.size === 0) node.deepMany = null
}

export const eachOwn = (node: TrieNode, visit: (effect: Effect) => void) => {
  if (node.own !== null) visit(node.own)
  node.ownMany?.forEach(visit)
}

export const eachDeep = (node: TrieNode, visit: (effect: Effect) => void) => {
  if (node.deep !== null) visit(node.deep)
  node.deepMany?.forEach(visit)
}

// the dep an `ownKeys` read records, as a reserved last segment on the
// enumerated object's own path: an ordinary trie child that no walk for a real
// key can reach, and that the subtree sweep still reaches when the whole object
// is replaced - which is correct, a new object is a new key set. A real
// property named " keys" collides with it, the same way a flat key containing
// a dot collides with the nested path of the same name (tests/reactive.test.ts)
const KEYS_SEGMENT = " keys"

const keysPath = (path: string): string => (path ? `${path}.${KEYS_SEGMENT}` : KEYS_SEGMENT)

// an array's length, as a dep suffix: see indexable, which asks whether an
// effect holds the length of the container a slot sits in
const LENGTH_SUFFIX = ".length"


const createTrieNode = (parent: TrieNode | null, segment: string): TrieNode =>
  ({ children: null, own: null, ownMany: null, deep: null, deepMany: null, parent, segment })

const isEmptyNode = (node: TrieNode): boolean =>
  node.own === null && node.deep === null && !node.ownMany?.size && !node.deepMany?.size && !node.children?.size

// reads the raw object behind a store proxy. Module-level (not per-store) so a
// value that is already reactive - in this store or in another one - can be
// unwrapped before being wrapped again. Without it, handing the same object to
// two stores has each one wrapping the other's proxies, and since a wrap walks
// what it wraps, the nesting compounds until the process stops responding
const RAW = Symbol("jq79.raw")

// a free function rather than a method on the store, because the store API is
// served from the root proxy alone (see storeApi): `store.$toRaw()` would work
// and `store.user.$toRaw()` would not, which is the case callers actually have.
// The RAW symbol travels on every proxy at every depth, so this works anywhere.
// What it returns is the real object, not a copy: writes to it notify nobody
export const $toRaw = <T>(value: T): T => {
  let raw: any = value
  while (raw !== null && typeof raw === "object" && raw[RAW]) raw = raw[RAW]
  return raw
}

// marks a store's *root* proxy. A store put inside another store (a setup
// script's `const local = $reactive(...)`) has to pass through whole: it owns
// its listeners and its $on/$effect, so unwrapping it would strip away the very
// thing it is. Nested proxies carry no such marker and are unwrapped freely
const STORE = Symbol("jq79.store")

const isStore = (value: any): boolean =>
  value !== null && typeof value === "object" && value[STORE] === true

// the effect the last $effect call made, set as that call returns - after its
// first run, so the effects that run created don't leave theirs here instead.
// How a Scope gets hold of the record behind the disposer $effect hands back,
// without $effect returning anything more than it always has (see Scope.effect)
let created: Effect | null = null

// active $effect() runs, innermost last - a module-level stack (rather than
// one per store) so nested effects across stores still nest correctly; reads
// during a proxy's `get` trap are attributed to whichever run is on top
const trackerStack: Set<string>[] = []

// the effect whose run is on top of trackerStack, or null while tracking is
// suspended. A store read by an effect it doesn't hold adopts it (see adopt)
let activeEffect: Effect | null = null

// runs fn with dependency tracking suspended - reads inside it are attributed
// to a throwaway set instead of the currently running effect
export const untracked = <T>(fn: () => T): T => {
  trackerStack.push(new Set())
  const outer = activeEffect
  activeEffect = null
  try {
    return fn()
  } finally {
    trackerStack.pop()
    activeEffect = outer
  }
}

// `reindex` holds one callback per store this effect is registered with (its
// own, plus any it was attached to), each keeping that store's trie in step
// with the deps of the last settled run. It lives on the effect rather than
// in a per-store map because `run` has to reach it without a lookup
//
// `home` is the effect set of the store that created it, which is what lets a
// read skip the adoption check with one comparison. `adopted` maps every other
// store that took it on (by that store's effect set) to the handle detaching
// it, and `read` collects the ones the current run read - a store the settled
// run didn't read lets go of it (see adopt)
export type Effect = {
  deps: Set<string>
  run: () => void
  reindex: Set<(deps: Set<string>) => void>
  deep: boolean
  order: number
  home: Set<Effect>
  adopted: Map<Set<Effect>, Unsubscribe> | null
  read: Set<Set<Effect>> | null
}

// the settled run read none of these stores: they stop waking the effect.
// `current = second` must leave `first` with nothing of it, or a write to the
// store it dropped still re-runs it - it is indexed there under the same
// namespace-free paths it reads off `second`
const releaseUnread = (effect: Effect) => {
  effect.adopted!.forEach((detach, store) => {
    if (effect.read?.has(store)) return
    detach()
    effect.adopted!.delete(store)
  })
}

const releaseAll = (effect: Effect) => {
  effect.adopted?.forEach(detach => detach())
  effect.adopted = null
}

// creation order, module-wide. The flat `effects` set used to give this for
// free - iterating it ran effects oldest-first, so a parent's bindings always
// went before those of a child it had rendered. Matching through the trie
// returns them in walk order instead, and the tutorial's setup scripts are
// sensitive to it (a child effect running before its parent's re-sync reads
// state the parent has not written yet). Effects are ordered explicitly rather
// than left to whatever the index happens to yield
let effectsCreated = 0

// $batch: while it is above 0, a woken effect is queued here instead of run -
// once, however many writes woke it - against the effect set of the store that
// woke it, which is how the flush still skips one disposed in the meantime.
// Module-level because one change often spans two stores (a store and the one
// it is bridged into), and only one queue can order them.
// See RECORD/2026-11-12.batch.md
let batchDepth = 0
let batched: Map<Effect, Set<Effect>> | null = null
// the batch is dispatch's, not an explicit $batch (see openDispatch)
let implicitBatch = false

const queueBatched = (matched: Iterable<Effect>, effects: Set<Effect>) => {
  const queue = (batched ??= new Map())
  for (const effect of matched) {
    // an effect writing what it reads re-runs inside its own loop, as it does
    // outside a batch, and is cut off there with its own message
    if (implicitBatch && effect === activeEffect) effect.run()
    else if (!queue.has(effect)) queue.set(effect, effects)
  }
}

// oldest first, like runMatched. Runs with the batch still open, so what a
// flushed effect writes queues into the next round of this same flush rather
// than running mid-round - the batch settles before $batch returns
const flushBatched = () => {
  for (let rounds = 0; batched?.size; rounds++) {
    if (rounds === 100) {
      console.error(`jq79: ${implicitBatch ? "a write" : "a $batch"} kept waking effects for 100 rounds (an effect writes what it reads); giving up on it settling`)
      batched!.clear()
      return
    }
    const woken = batched!
    batched = new Map()
    const ordered = Array.from(woken.keys()).sort((a, b) => a.order - b.order)
    ordered.forEach(effect => { if (woken.get(effect)!.has(effect)) effect.run() })
  }
}

// runs `fn`, letting its writes land and notify listeners as they happen, and
// runs every effect they woke once, after it returns, against the final state.
// Nested batches flush at the outermost. A throw still flushes - the writes it
// made did land - and is rethrown
export const $batch = <T>(fn: () => T): T => {
  if (batchDepth++ === 0) batched = null
  try {
    return fn()
  } finally {
    if (batchDepth === 1) {
      try {
        flushBatched()
      } finally {
        batchDepth = 0
        batched = null
      }
    } else batchDepth--
  }
}

// resolves once every effect pending when it was called has run. A batch -
// explicit, or the one every event handler runs in - is synchronous: it opens
// and flushes inside one call stack, so by the time any promise callback runs
// it has flushed. A resolved promise is therefore already "after the flush",
// and `await $tick()` is the documented way to say it rather than an
// accident of `await` (RECORD/2026-11-17.closing-the-gap-with-svelte.md, A)
export const $tick = (): Promise<void> => Promise.resolve()

// A write outside any $batch runs the effects it woke right away, as it always
// has - but what *their* writes wake waits until all of them have run, and then
// runs once, as a $batch would. Without it a write that two $computed derive
// from is a glitch: the first one's new value wakes a binding that reads both,
// which runs against the second one's OLD value before that one recomputes. A
// windowed list whose row height came from one and its items from the other
// rendered every row of the old list, unwindowed, for one pass
// (RECORD/2026-11-15.glitch-free-propagation.md). Still synchronous: all of
// it has run before the write returns. `batched` is allocated only when
// something is actually queued, so a write that wakes plain bindings pays a
// counter and nothing else
//
// Open and close rather than a wrapper taking a callback: this is every write's
// path, and a closure per write was measurable on update10k_x16
const openDispatch = () => {
  batchDepth = 1
  implicitBatch = true
}
const closeDispatch = () => {
  try {
    if (batched) flushBatched()
  } finally {
    batchDepth = 0
    batched = null
    implicitBatch = false
  }
}

// the deps an effect has before its first run, and what indexEffect compares
// its first run against. Never written to - every run installs a fresh set -
// so one frozen instance stands in for the two empty sets each effect used to
// allocate. 30,000 effects is 60,000 of them
const NO_DEPS: ReadonlySet<string> = new Set()

// an effect lives in exactly one store's `effects` set - the one whose
// $effect created it - and only that store's notify walks it. Content that
// reads two stores at once (a component's slot content: the parent's names
// plus the slot props the child passes it) needs one record in both sets, so
// a store serves this attach handle beside $on/$effect. Tracking already
// spans stores - trackerStack is module-level, so one run's deps are whatever
// it read, wherever it read it - only the waking didn't.
//
// Named like the compiled scripts' internals ($__effect, $__import) because it
// is one: `key in store` never answers true for a storeApi name, so `with`
// can't see it and no template expression can reach it.
//
// The cost, accepted: deps are dot-paths with no store namespace, so a name
// that exists in both stores wakes the effect from either. A spurious re-run,
// never a stale render
const ATTACH = "$__attach"

// whether an effect is registered with this store - the holder of a bridge
// asks, so it doesn't wake what the nested store already will (see effectsFor)
const HOLDS = "$__holds"

// the extra stores every effect created off a scope must be attached to. Read
// by createEffectScope off the scope it is given, so a scope can hand the
// arrangement down to whatever renders inside it (nested :each item scopes,
// a nested component's prop-sync effects) without every call site knowing
export const ALSO_WAKEN_BY = Symbol("jq79.alsoWakenBy")

// the effect scope that owns everything rendered under a data scope - set on a
// keyed :each row's item scope, pointing at that row's scope. Read the same
// way ALSO_WAKEN_BY is, off the data scope a new effect scope is created over,
// so every scope made anywhere inside the row registers with it: an :if branch,
// a nested :each and its rows, a component's prop sync, and slot content the
// row hands a child component, which is created by the child but closes over
// the row's names. That registry is what EffectScope.rerun walks
export const OWNER = Symbol("jq79.owner")

export const $reactive = <T extends Record<string, any>>(data: T): ReactiveDeepData<T> => {
  const exactListeners = new Map<string, Set<ChangeListener>>()
  const anyListeners = new Set<AnyChangeListener>()
  const effects = new Set<Effect>()

  // one proxy per raw object, for this store alone. Keyed by the *raw object*
  // rather than by its path, so identity travels with the object: :each diffs
  // its items by reference (Object.is), and a reordered list has to hand back
  // the same proxy for the same item or every row would re-render. The flip
  // side is that an object's path is fixed when it is first wrapped, so after a
  // reorder its notifications carry the old index - effects that read the list
  // itself still wake up (they hold its ancestor as a dep), which is what makes it a non-issue in
  // practice
  const proxies = new WeakMap<object, Record<string, any>>()

  // $on/$onAny/$effect are served from the root proxy's `get` instead of being
  // defined on the object: a store must leave nothing behind on the data it was
  // handed, and two stores over one object would otherwise clobber each other's
  // handles. Null-prototype, so `key in storeApi` can't match Object.prototype
  const storeApi: Record<string, any> = Object.create(null)

  // this store's dep index (see TrieNode). Segments come from splitting a
  // dotKey on ".", which is also why a flat key written as "a.b" indexes
  // exactly where the nested a.b lives - the collision dot-paths have always
  // had, preserved rather than special-cased
  const depTrie = createTrieNode(null, "")

  // hands back the node it registered on, which is what lets a removal skip the
  // path entirely (see indexEffect)
  const insertDep = (dep: string, effect: Effect): TrieNode => {
    // the dots walked in place rather than split: this runs per binding
    // created, and the array and closure split().forEach built were thrown
    // away at once. RECORD/2026-11-18.two-small-create-costs.md
    let node = depTrie
    for (let from = 0; ;) {
      const dot = dep.indexOf(".", from)
      const segment = dot === -1 ? dep.slice(from) : dep.slice(from, dot)
      const children = (node.children ??= new Map())
      let child = children.get(segment)
      if (!child) {
        child = createTrieNode(node, segment)
        children.set(segment, child)
      }
      node = child
      if (dot === -1) break
      from = dot + 1
    }
    if (effect.deep) addDeep(node, effect)
    else addOwn(node, effect)
    return node
  }

  // prunes the nodes it empties on the way back up, so a list that churns
  // through rows doesn't leave the trie growing over the dead ones. Follows
  // `parent` rather than re-walking from the root: tearing down a 10,000-row
  // table is 30,000 of these, and splitting each path again to find a node the
  // caller was already holding is most of what that used to cost
  const removeDep = (node: TrieNode, effect: Effect) => {
    if (effect.deep) removeDeep(node, effect)
    else removeOwn(node, effect)
    let current: TrieNode | null = node
    while (current?.parent && isEmptyNode(current)) {
      current.parent.children!.delete(current.segment)
      current = current.parent
    }
  }

  const nodeAt = (dep: string): TrieNode | undefined => {
    let node: TrieNode | undefined = depTrie
    for (const segment of dep.split(".")) {
      node = node.children?.get(segment)
      if (!node) return undefined
    }
    return node
  }

  // every effect this write concerns. Two directions, and they are not
  // symmetric:
  //
  // - **downwards**, always: whatever hangs off the node the walk lands on. A
  //   dep of "user.name" hears `user = {...}`, because replacing the object
  //   replaced the name with it.
  // - **upwards**, only where an ancestor dep is the only channel a change
  //   has (see `coarsePath`). A dep of "data" does NOT hear
  //   `data[5].label = x`: an effect that read the array on its way to row
  //   7's label has no stake in row 5's, and waking all of them is what made
  //   100 row writes cost 100,000 effect runs - see
  //   RECORD/2026-08-23.narrow-the-wake-rule.md
  //
  // Returned as a snapshot, so the effects it wakes can reindex themselves -
  // or dispose each other - while it drains
  const effectsFor = (dotKey: string): Set<Effect> => {
    const matched = new Set<Effect>()
    const sweep = (from: TrieNode) => {
      const pending = from.children ? [...from.children.values()] : []
      while (pending.length) {
        const next = pending.pop()!
        eachOwn(next, effect => matched.add(effect))
        eachDeep(next, effect => matched.add(effect))
        next.children?.forEach(child => pending.push(child))
      }
    }

    let node: TrieNode | undefined = depTrie
    const segments = dotKey.split(".")
    let path = ""
    for (let depth = 0; depth < segments.length - 1; depth++) {
      node = node.children?.get(segments[depth])
      if (!node) return matched
      path = path ? `${path}.${segments[depth]}` : segments[depth]
      eachDeep(node, effect => matched.add(effect))
      // a nested store sits here: an effect that read through it holds this
      // path and nothing below it, so its own set is the whole channel
      //
      // ...except an effect the nested store already wakes itself: one that
      // read into it was adopted there (see adopt), and matches its own paths
      // precisely. Waking it here too ran it twice per write
      const bridged = bridges.get(path)
      if (bridged) eachOwn(node, effect => { if (!bridged.store[HOLDS](effect)) matched.add(effect) })
      // ...whereas an array's length stands for the array: everything that
      // read an element has to hear a truncation, and those deps are below
      if (depth === segments.length - 2 && segments[depth + 1] === "length") {
        eachOwn(node, effect => matched.add(effect))
        sweep(node)
      }
    }
    node = node.children?.get(segments[segments.length - 1])
    if (!node) return matched
    eachOwn(node, effect => matched.add(effect))
    eachDeep(node, effect => matched.add(effect))
    sweep(node)
    return matched
  }

  // whether path[start..end) is an array index - all digits, so `data.6` is a
  // slot and `data.tags` is not. Read off the path in place: this runs per
  // ancestor of every dep an effect holds
  const isSlotSegment = (path: string, start: number, end: number): boolean => {
    if (start === end) return false
    for (let at = start; at < end; at++) {
      const code = path.charCodeAt(at)
      if (code < 48 || code > 57) return false
    }
    return true
  }

  // Reaching `data[5].label` reads three paths and tracks all three, but for an
  // ordinary effect an ancestor carries no information the leaf doesn't: a
  // write to "data" reaches "data.5.label" through the subtree sweep anyway.
  // Dropping them is a third of the index to build, hold and tear down on a
  // list of any size.
  //
  // An **array slot** is the exception, and it is the reason this isn't simply
  // "every ancestor". A splice wakes the slots it shifted and deliberately
  // does not sweep below them - what sits under a slot belongs to the row that
  // was wrapped there, and that row did not change (see splicedAt). So the
  // effect that read `data[6].label` has to keep `data.6` as a dep of its own,
  // or removing a row ahead of it leaves the binding showing the old row's
  // label. A row binding inside a `:each` never read the slot and so keeps
  // nothing extra - it holds one dep and doesn't reach this code at all
  //
  // ...unless the effect also holds the container's **length**, and then the
  // slots are redundant again: a splice always changes the length and
  // `notifyReplaced` announces it exactly, so whoever tracked the length hears
  // every shift there is without a slot dep of their own. That is not a
  // detail - the `:each` list effect reads the length *and* every slot, so
  // without this clause it indexes a second dep per row, and `clearLarge`
  // measured +4.5% (4 of 4 rounds, ±2.7% noise) tearing them all down again
  //
  // Not for a `deep` effect, where it is exactly backwards - a forwarding
  // effect wakes off its *ancestor* entries, so its shallowest dep is the one
  // doing the work and the leaves are the redundant ones
  const indexable = (effect: Effect, deps: Set<string>): Set<string> => {
    if (effect.deep || deps.size < 2) return deps
    // an ancestor that isn't a slot is redundant, and they are marked by
    // walking each dep's own dots rather than comparing deps against each
    // other: a `:each` over 10,000 rows tracks 10,000 deps, and the pairwise
    // version of this was 100,000,000 string comparisons
    // which containers this effect tracks the length of, resolved in one pass
    // so the walk below can ask without building a `${container}.length` per
    // slot it meets - a list effect meets one per row
    const lengthTracked = new Set<string>()
    deps.forEach(dep => { if (dep.endsWith(LENGTH_SUFFIX)) lengthTracked.add(dep.slice(0, -LENGTH_SUFFIX.length)) })

    const redundant = new Set<string>()
    deps.forEach(dep => {
      let from = 0
      // the ancestor one level up, carried rather than re-sliced: it is the
      // container of the segment being looked at, and it was already built
      let parent = ""
      for (let dot = dep.indexOf("."); dot !== -1; dot = dep.indexOf(".", dot + 1)) {
        const ancestor = dep.slice(0, dot)
        // `from > 0` because a slot needs a container to be a slot of: a
        // top-level numeric key is a key of the store's root object, and no
        // splice can shift it
        const slot = from > 0 && isSlotSegment(dep, from, dot)
        if (!slot || lengthTracked.has(parent)) redundant.add(ancestor)
        parent = ancestor
        from = dot + 1
      }
    })
    if (!redundant.size) return deps
    const kept = new Set<string>()
    deps.forEach(dep => { if (!redundant.has(dep)) kept.add(dep) })
    return kept
  }

  // registers `effect` with this store's trie and keeps it in step. Each store
  // tracks what it indexed for the effect separately, because a detach must
  // clear this trie without touching the others
  const indexEffect = (effect: Effect): Unsubscribe => {
    // dep -> the node it sits on, so removal never re-walks a path: the
    // overwhelmingly common re-run has identical deps and touches the trie not
    // at all, and a disposal goes straight to the nodes it registered
    // almost every effect ends up with exactly one dep once the redundant
    // ancestors are pruned - a row binding reads one path - so the single case
    // is held in two slots and the Map is allocated only when a second arrives
    let soleDep: string | null = null
    let soleNode: TrieNode | null = null
    let indexed: Map<string, TrieNode> | null = null
    // what the last run tracked, before pruning. The comparison has to happen
    // against these rather than against what is indexed, because pruning them
    // is itself work this fast path exists to skip
    let lastTracked: ReadonlySet<string> = NO_DEPS

    const placed = (dep: string): boolean =>
      indexed ? indexed.has(dep) : soleDep === dep

    const place = (dep: string) => {
      const node = insertDep(dep, effect)
      if (indexed) indexed.set(dep, node)
      else if (soleDep === null) { soleDep = dep; soleNode = node }
      else {
        indexed = new Map([[soleDep, soleNode!], [dep, node]])
        soleDep = soleNode = null
      }
    }

    const unplaceStale = (deps: Set<string>) => {
      if (indexed) {
        indexed.forEach((node, dep) => {
          if (deps.has(dep)) return
          removeDep(node, effect)
          indexed!.delete(dep)
        })
        return
      }
      if (soleDep !== null && !deps.has(soleDep)) {
        removeDep(soleNode!, effect)
        soleDep = soleNode = null
      }
    }

    const unplaceAll = () => {
      if (indexed) indexed.forEach(node => removeDep(node, effect))
      else if (soleNode) removeDep(soleNode, effect)
      indexed = null
      soleDep = soleNode = null
    }
    const sync = (tracked: Set<string>) => {
      // an effect that re-runs almost always reads exactly what it read last
      // time, and this is on the path of every single run: same count and every
      // path seen before means nothing about the index can have changed
      if (tracked.size === lastTracked.size) {
        let unchanged = true
        tracked.forEach(dep => { unchanged &&= lastTracked.has(dep) })
        if (unchanged) return
      }
      lastTracked = tracked
      const deps = indexable(effect, tracked)
      unplaceStale(deps)
      deps.forEach(dep => { if (!placed(dep)) place(dep) })
    }
    effect.reindex.add(sync)
    sync(effect.deps) // an effect attached after it first ran arrives with deps
    return () => {
      effect.reindex.delete(sync)
      unplaceAll()
      lastTracked = NO_DEPS
    }
  }

  // wakes the effects sitting on one exact path, without the subtree sweep a
  // full notify does. Two callers want this: a key-set change (nothing under
  // the object changed, only which keys it has) and a container replaced by one
  // holding the same elements (see notifyReplaced)
  const wakeExactly = (dep: string) => {
    const node = nodeAt(dep)
    if (node) {
      const matched = new Set<Effect>()
      eachOwn(node, effect => matched.add(effect))
      eachDeep(node, effect => matched.add(effect))
      runMatched(matched)
    }
  }

  // an object's key set changed. Effects only - a key set isn't a value, so
  // there is nothing to hand $on/$onAny that they don't already get from the
  // key's own notification
  const notifyKeys = (path: string) => wakeExactly(keysPath(path))

  // oldest first, and re-checking membership as it goes: an effect disposed by
  // an earlier one in this same pass (a list diff tearing down the rows it just
  // woke) must not run
  const runMatched = (matched: Set<Effect>) => {
    if (batchDepth) return queueBatched(matched, effects)
    const ordered = Array.from(matched)
    // effects are usually collected in creation order already - one node's set
    // is filled as its effects are made, and a subtree sweep of a freshly-built
    // list walks them the same way. Checking costs one pass; sorting a woken
    // set of 10,000 costs rather more
    let sorted = true
    for (let i = 1; sorted && i < ordered.length; i++) sorted = ordered[i - 1].order < ordered[i].order
    if (!sorted) ordered.sort((a, b) => a.order - b.order)
    openDispatch()
    try {
      for (const effect of ordered) if (effects.has(effect)) effect.run()
    } finally {
      closeDispatch()
    }
  }

  const notify = (dotKey: string, value: any, isNewKey = false) => {
    exactListeners.get(dotKey)?.forEach(listener => listener(value, dotKey))
    anyListeners.forEach(listener => listener(dotKey, value))
    // a newly-created key re-runs every effect: an effect that read the
    // name while it didn't exist couldn't track it (`with` skipped the
    // store entirely), so dep matching would never wake it up
    if (isNewKey) {
      if (batchDepth) queueBatched(effects, effects)
      else {
        openDispatch()
        try {
          effects.forEach(effect => effect.run())
        } finally {
          closeDispatch()
        }
      }
    }
    // `effects.has` stands in for the membership check `effects.forEach` used
    // to give for free: an effect disposed by an earlier effect in this same
    // notify (a list diff tearing down the rows it just woke) must not run
    else runMatched(effectsFor(dotKey))
  }

  // both sides are containers of the same kind, so what changed can be asked
  // rather than assumed. Not the same object - that case never gets here (a
  // same-reference write is the deep-touch channel and stays loud), and not a
  // store on either side, which passes through whole
  const replaceable = (previous: any, next: any): boolean =>
    previous !== next &&
    previous !== null && next !== null &&
    typeof previous === "object" && typeof next === "object" &&
    !isStore(previous) && !isStore(next) &&
    isPlainData(previous) && isPlainData(next) &&
    Array.isArray(previous) === Array.isArray(next)

  // which keys hold a different value than they did, or null when so many do
  // that notifying them one at a time would cost more than sweeping the
  // container. Arrays - the case this exists for - are walked by index, so a
  // 10,000 element list is compared without building a key array or a set of
  // them: that bookkeeping alone was costing more than it saved on every
  // replacement that ends up sweeping anyway
  const GIVE_UP: null = null

  // `exact` marks the keys as slots whose occupant *moved* rather than values
  // that changed: nothing under them is different, so the subtree each one
  // would otherwise sweep must be left alone (see splicedAt)
  // `keysChanged` answers the `@keys` dep - what an effect records when it reads
  // Object.keys(container). It is not `keys.length > 0`: a replacement can
  // change every value and no key name at all, and it used to be decided by
  // comparing key COUNTS, which misses swapping one name for another
  // (RECORD/2026-08-25.two-defects-a-review-found.md)
  type Difference = { keys: string[]; exact: boolean; keysChanged: boolean }

  const NOT_SPLICED = -1

  // one element inserted into or removed from an array: from the cut onwards
  // every element is the very same element, one slot over. `data.filter(...)`
  // - the most ordinary edit anyone makes to a list - reads as "over half the
  // container differs" to the walk below, which gives up and has the whole
  // subtree swept; this recognises the shift for what it is. O(n), no
  // allocation, and O(1) to reject on any pair whose lengths differ by
  // anything but one. See RECORD/2026-08-23.notify-a-splice.md
  const splicedAt = (previous: any[], next: any[]): number => {
    const grew = next.length > previous.length
    const shorter = grew ? previous : next
    const longer = grew ? next : previous
    let start = 0
    while (start < shorter.length && Object.is($toRaw(shorter[start]), $toRaw(longer[start]))) start++
    for (let index = start; index < shorter.length; index++) {
      if (!Object.is($toRaw(shorter[index]), $toRaw(longer[index + 1]))) return NOT_SPLICED
    }
    return start
  }

  const whatChanged = (previous: any, next: any): Difference | null => {
    if (Array.isArray(next)) {
      const before = previous.length
      const after = next.length
      // an array's keys are 0..length-1, so its length IS its key set - and
      // nothing here walks the 10,000 elements a second time to learn that
      const keysChanged = before !== after
      // nothing on one side means nothing to reuse on the other
      if (!before || !after) return GIVE_UP
      const span = Math.max(before, after)
      if (Math.abs(before - after) === 1) {
        const start = splicedAt(previous, next)
        if (start !== NOT_SPLICED) {
          const slots: string[] = []
          for (let index = start; index < span; index++) slots.push(String(index))
          return { keys: slots, exact: true, keysChanged }
        }
      }
      const changed: string[] = []
      for (let index = 0; index < span; index++) {
        if (Object.is($toRaw(previous[index]), $toRaw(next[index]))) continue
        changed.push(String(index))
        if (changed.length * 2 >= span) return GIVE_UP
      }
      return { keys: changed, exact: false, keysChanged }
    }
    const previousKeys = Object.keys(previous)
    const nextKeys = Object.keys(next)
    const keys = new Set([...previousKeys, ...nextKeys])
    if (!keys.size) return GIVE_UP
    const changed: string[] = []
    keys.forEach(key => { if (!Object.is($toRaw(previous[key]), $toRaw(next[key]))) changed.push(key) })
    // Object.keys answers in insertion order, so the ORDER is part of the answer
    // and a rebuild that sorts the same names - Object.fromEntries(entries.sort())
    // - changes what an effect reading it sees. A union larger than either side
    // would catch a swapped name; walking the two arrays catches that and the
    // reorder both, off arrays this already had to build
    const keysChanged =
      previousKeys.length !== nextKeys.length || previousKeys.some((key, index) => key !== nextKeys[index])
    return changed.length * 2 >= keys.size ? GIVE_UP : { keys: changed, exact: false, keysChanged }
  }

  // A container replaced by another container: notify the elements that
  // actually differ instead of the container and everything under it.
  // `data = [...data, ...more]` holds the very same row objects at every index
  // it had before, so waking all thirty thousand of their bindings to re-render
  // identical output is ~150ms of a 208ms append - see
  // RECORD/2026-08-23.notify-the-difference.md
  //
  // One level deep on purpose: an element that differs is a changed value, and
  // notifying it sweeps its own subtree, which is what a changed value deserves.
  // A spliced element is the exception - it did not change, it moved - and its
  // slots are woken without that sweep (see splicedAt)
  const notifyReplaced = (dotKey: string, previous: any, next: any, notified: any) => {
    // one write, one wake: every path below contributes to a single set that
    // runs once at the end. Notifying them one at a time re-ran an effect that
    // depends on several of them once per path
    const matched = new Set<Effect>()
    const collectExact = (dep: string) => {
      const node = nodeAt(dep)
      if (node) {
        eachOwn(node, effect => matched.add(effect))
        eachDeep(node, effect => matched.add(effect))
      }
    }

    const difference = whatChanged(previous, next)
    // when most of the container differs there is nothing to spare: `data = []`
    // and a wholesale replacement change every key, and reaching each one
    // through its own trie walk costs more than the single sweep it replaces.
    // whatChanged says so by giving up. The decision has to come before
    // anything is announced, or the plain notify would fire the container's
    // listeners a second time
    if (!difference) return notify(dotKey, notified)

    exactListeners.get(dotKey)?.forEach(listener => listener(notified, dotKey))
    // $onAny hears the container and nothing else, exactly as it did when this
    // was one notify. It is what a bridge re-notifies upstairs, and the holder
    // sweeps its own side off that one path - announcing each changed element
    // as well would be a thousand redundant notifications for the same news
    anyListeners.forEach(listener => listener(dotKey, notified))
    // the container itself did change: whoever read it, or forwards it whole,
    // hears that - but nothing is swept on its account
    collectExact(dotKey)

    difference.keys.forEach(key => {
      const child = `${dotKey}.${key}`
      // the value is built only for a listener that asked for it: a splice
      // announces every slot it shifted, and wrapping a thousand rows to hand
      // them to nobody is exactly the kind of work this path exists to avoid
      const listeners = exactListeners.get(child)
      if (listeners) {
        const after = $toRaw(next[key])
        const value = isWrappable(after) ? wrap(after, child) : after
        listeners.forEach(listener => listener(value, child))
      }
      // a shifted slot has a new occupant and nothing under it changed - the
      // rows themselves are untouched - so whoever read the slot is the whole
      // audience, and the bindings below it are not woken
      if (difference.exact) collectExact(child)
      else effectsFor(child).forEach(effect => matched.add(effect))
    })
    // the key SET, not the count: replacing { a, b, c, d } with { a, b, c, e }
    // leaves both at four and changes what Object.keys answers
    if (difference.keysChanged) collectExact(keysPath(dotKey))
    // an array's length is a real dep (a `:each` reads it on its way through
    // list.map) and is not one of the keys walked above. Collected exactly:
    // the sweep a length write normally carries is for a truncation, and the
    // elements that a shrink dropped are already in `keys`
    if (Array.isArray(next) && previous.length !== next.length) {
      const lengthKey = `${dotKey}.length`
      exactListeners.get(lengthKey)?.forEach(listener => listener(next.length, lengthKey))
      collectExact(lengthKey)
    }
    runMatched(matched)
  }

  const isWrappable = (value: any): value is Record<string, any> =>
    value !== null && typeof value === "object" && isPlainData(value)

  // a store nested inside this one keeps its own listeners and its own effects,
  // and this store's effects are not among them - so a write through the inner
  // store notifies nobody out here, and a component rendering `{{ cart.items }}`
  // off a `$reactive` it was handed would never update. The holder subscribes
  // instead, and re-notifies the inner store's changes under the path it sits at
  // ("items.0" -> "cart.items.0"). An effect that read through `cart` recorded
  // exactly that path's ancestor as a dependency, so the trie walk wakes it.
  // Chains compose: re-notifying runs this store's own $onAny listeners, which
  // is how a store two levels down still reaches the top
  const bridges = new Map<string, { store: any; unsubscribe: Unsubscribe }>()

  const bridge = (store: any, path: string) => {
    const current = bridges.get(path)
    if (current?.store === store) return
    current?.unsubscribe()
    bridges.set(path, {
      store,
      unsubscribe: store.$onAny((dotKey: string, value: any) => notify(`${path}.${dotKey}`, value)),
    })
  }

  // the key no longer holds the store it held: stop listening to it
  const unbridge = (path: string) => {
    bridges.get(path)?.unsubscribe()
    bridges.delete(path)
  }

  // the reactive view of `raw`, created on demand. Callers must hand it a raw
  // object (see $toRaw at both call sites): wrapping a proxy is what compounds
  const wrap = (raw: Record<string, any>, path: string): Record<string, any> => {
    const cached = proxies.get(raw)
    if (cached) return cached

    // keys that were deleted off this object. `with ($scope)` resolves a name
    // through [[HasProperty]], so without a claim here a deleted key would fall
    // through to globalThis and the *whole* expression would die of
    // ReferenceError - `user ? user.name : "none"` must take its else branch
    // instead. The cost: `"user" in store` stays true after a delete
    let tombstones: Set<string> | null = null

    const proxy: Record<string, any> = new Proxy(raw, {
      has(target, key) {
        return Reflect.has(target, key) || (typeof key === "string" && tombstones?.has(key) === true)
      },
      // reading the key set is a dependency of its own: `Object.keys(props)`,
      // `{...props}`, `for...in` and renderEach's walk of a list's keys all care
      // about which keys exist, not about what any one of them holds. It used
      // to be caught only by the coarse ancestor rule, which is now gone -
      // this is the same job Svelte gives a per-object `version` signal, held
      // as an ordinary trie child under a reserved final segment (see
      // KEYS_SEGMENT), so adds and deletes wake exactly the effects enumerating
      ownKeys(target) {
        trackerStack[trackerStack.length - 1]?.add(keysPath(path))
        if (activeEffect !== null && activeEffect.home !== effects) adopt(activeEffect)
        return Reflect.ownKeys(target)
      },
      get(target, key, receiver) {
        if (key === RAW) return target
        if (key === STORE) return path === ""
        if (typeof key !== "string") return Reflect.get(target, key, receiver)
        if (path === "" && key in storeApi) return storeApi[key]

        const dotKey = path ? `${path}.${key}` : key
        trackerStack[trackerStack.length - 1]?.add(dotKey)
        if (activeEffect !== null && activeEffect.home !== effects) adopt(activeEffect)

        // nested objects are wrapped here rather than up front, so the object
        // handed to $reactive is never rewritten
        const value = Reflect.get(target, key, receiver)
        if (isStore(value)) {
          bridge(value, dotKey)
          return value
        }

        const raw = $toRaw(value)
        return isWrappable(raw) ? wrap(raw, dotKey) : raw
      },
      set(target, key: string, value, receiver) {
        // an assignment delegated up the prototype chain from a derived scope
        // (Object.create(store) child, or a wrapping proxy): if the key isn't
        // a real property of this store, honor the receiver so the new binding
        // lands on the derived scope - a scope-local variable, not a store
        // mutation, so no notify. If the key IS a store property, fall through
        // and mutate the store itself regardless of receiver, so assignments
        // like @click="count = count + 1" work from any nested scope
        if (receiver !== proxy && !Object.prototype.hasOwnProperty.call(target, key)) {
          return Reflect.set(target, key, value, receiver)
        }

        const dotKey = path ? `${path}.${key}` : key
        // store the raw value, never a proxy - including one of our own, so
        // that `list = [list[1], list[0]]` doesn't write proxies back into the
        // data. Reads re-wrap it, from the cache, as the very same proxy. A
        // whole store assigned in is the exception: it stays as it is
        const stored = isStore(value) ? value : $toRaw(value)
        const isNewKey = !Object.prototype.hasOwnProperty.call(target, key)
        // a primitive write that changes nothing notifies nobody: it's what
        // lets an effect write the value it just read (a normalizing
        // assignment, a prop sync) and settle instead of waking itself
        // forever. Only primitives and functions: re-writing the SAME object
        // reference stays loud, because that is the cross-store "deep touch"
        // channel - a parent's prop sync forwards `user.name = x` to the
        // child's store by re-assigning the same `user`, and the child's
        // listeners live on the child's store, not the parent's. A new key
        // always announces itself - the sweep is its whole point
        if (!isNewKey && Object.is(target[key], stored) && (stored === null || typeof stored !== "object")) return true
        const previous = target[key]
        // a raw value's replacement is raw: the mark is on the key's contents,
        // the way the author wrote it (`let data = $raw([])`), not on one array
        if (previous !== null && typeof previous === "object" && RAW_VALUES.has(previous) &&
            stored !== null && typeof stored === "object" && !isStore(stored)) RAW_VALUES.add(stored)
        target[key] = stored
        tombstones?.delete(key) // the key exists again: no claim needed
        if (isStore(stored)) bridge(stored, dotKey)
        else unbridge(dotKey)
        const notified = isStore(stored) || !isWrappable(stored) ? stored : wrap(stored, dotKey)
        // a new key already re-runs every effect in the store (see notify), so
        // the key set growing needs no announcement of its own - only a delete,
        // which wakes precisely, does
        if (!isNewKey && replaceable(previous, stored)) notifyReplaced(dotKey, previous, stored, notified)
        else notify(dotKey, notified, isNewKey)
        return true
      },
      // `delete data.user` is a plain-object mutation like any other, so it
      // notifies like one - with `undefined`, which is what a read returns
      // afterwards. Array methods that shrink (pop, splice) delete their dead
      // slots through this trap too. No new-key sweep: whoever depended on the
      // key tracked it while it existed, so dep matching wakes exactly them
      deleteProperty(target, key) {
        if (typeof key !== "string") return Reflect.deleteProperty(target, key)
        const had = Object.prototype.hasOwnProperty.call(target, key)
        const deleted = Reflect.deleteProperty(target, key)
        if (deleted && had) {
          const dotKey = path ? `${path}.${key}` : key
          ;(tombstones ??= new Set()).add(key)
          unbridge(dotKey) // a nested store it held: stop listening to it
          notify(dotKey, undefined)
          // the key set shrank: whoever enumerated this object hears it even
          // if it never read the key that went (see the ownKeys trap)
          notifyKeys(path)
        }
        return deleted
      }
    })

    proxies.set(raw, proxy)
    return proxy
  }

  const reactive = wrap($toRaw(data), "") as ReactiveDeepData<T>

  // a store handed in with the data (a prop, or render data) is bridged here
  // rather than on first read, so a listener registered before anything reads
  // the key still hears it. Only the top level is scanned: that's where a prop
  // lands, and descending would mean walking whatever else was handed in - a
  // highlighter, an API client - to its leaves. A store sitting deeper is
  // bridged when the read that reaches it wraps its parent
  Object.entries($toRaw(data)).forEach(([key, value]) => {
    if (isStore(value)) bridge(value, key)
  })

  const $on = (dotKey: string, listener: ChangeListener, { immediate = false }: ListenerOptions = {}): Unsubscribe => {
    if (!exactListeners.has(dotKey)) exactListeners.set(dotKey, new Set())
    exactListeners.get(dotKey)!.add(listener)
    if (immediate) listener(getByPath(reactive, dotKey), dotKey)
    return () => exactListeners.get(dotKey)?.delete(listener)
  }

  const $onAny = (listener: AnyChangeListener, { immediate = false }: ListenerOptions = {}): Unsubscribe => {
    anyListeners.add(listener)
    if (immediate) walkLeaves(reactive, "", (dotKey, value) => listener(dotKey, value))
    return () => anyListeners.delete(listener)
  }

  const $effect = (run: () => void, { deep = false, alsoWakenBy }: EffectOptions = {}): Unsubscribe => {
    // a notify landing while this effect runs (an item's render writing to
    // the store, waking the very effect that is rendering it) must not
    // re-enter mid-run - the half-done run would race its own repeat over
    // shared state, which is how :each once tripled its rows. It marks the
    // run dirty instead, and repeats *after* it finishes, against settled
    // state, until clean. Still fully synchronous: everything happens before
    // the triggering assignment returns
    let running = false
    let dirty = false
    const effect: Effect = {
      deps: NO_DEPS as Set<string>,
      reindex: new Set(),
      deep,
      order: effectsCreated++,
      home: effects,
      adopted: null,
      read: null,
      run: () => {
        if (running) {
          dirty = true
          return
        }
        running = true
        try {
          let cycles = 0
          do {
            dirty = false
            effect.read = null
            const deps = new Set<string>()
            trackerStack.push(deps)
            const outer = activeEffect
            activeEffect = effect
            try {
              run()
            } finally {
              trackerStack.pop()
              activeEffect = outer
              effect.deps = deps
            }
          } while (dirty && ++cycles < 100)
          // an effect that keeps writing its own dependencies used to die by
          // stack overflow; now it is cut off and named
          if (dirty) console.error("jq79: an effect re-woke itself 100 times in a row (it writes what it reads); giving up on it settling")
        } finally {
          running = false
          if (effect.adopted) releaseUnread(effect)
          // the settled deps are the only ones worth indexing: the repeats of
          // a dirty run overwrite each other, and a notify that lands mid-run
          // is queued rather than dispatched, so nothing reads the index in
          // between. In `finally` so a run that throws still leaves the index
          // matching the deps the run did commit
          effect.reindex.forEach(sync => sync(effect.deps))
        }
      },
    }
    effects.add(effect)
    const stopIndexing = indexEffect(effect)
    const forget = () => {
      effects.delete(effect)
      stopIndexing()
      releaseAll(effect)
    }
    // the shared case is rare (only slot content asks for it) and this
    // function is on the stack for as long as whatever it renders - a
    // component that renders itself stacks 200 of these - so it keeps the
    // shape it had, and the extra bookkeeping lives in its own frame
    if (alsoWakenBy?.length) return attachAndRun(effect, alsoWakenBy, forget)
    effect.run()
    created = effect
    return forget
  }

  // attached before the first run, so a store that notifies during it (a setup
  // script's write, a prop sync) reaches this effect like any other
  const attachAndRun = (effect: Effect, alsoWakenBy: Record<string, any>[], forget: Unsubscribe): Unsubscribe => {
    const detach = alsoWakenBy.map(store => store?.[ATTACH]?.(effect)).filter(Boolean) as Unsubscribe[]
    effect.run()
    created = effect
    return () => {
      forget()
      detach.forEach(drop => drop())
    }
  }

  const $__attach = (effect: Effect): Unsubscribe => {
    effects.add(effect)
    const stopIndexing = indexEffect(effect)
    return () => {
      effects.delete(effect)
      stopIndexing()
    }
  }

  // an effect of another store just read this one. Tracking spans stores -
  // the deps it recorded are this store's paths - but waking did not: the
  // effect sat in its own store's index alone, where `list.1.busy` means
  // nothing, so a write here reached it only if it had also read the path
  // this store sits at in its own, and then through the bridge's catch-all.
  // A `:each` row reads its item directly and never does, so it never updated.
  // Registered here like slot content is (see ATTACH), and detached when the
  // effect is disposed
  //
  // Only an effect that isn't already registered here some other way: slot
  // content is attached to both its stores for as long as it lives, and is
  // not this function's to release
  const adopt = (effect: Effect) => {
    ;(effect.read ??= new Set()).add(effects)
    if (effect.adopted?.has(effects) || effects.has(effect)) return
    ;(effect.adopted ??= new Map()).set(effects, $__attach(effect))
  }

  const $dispose = () => {
    bridges.forEach(({ unsubscribe }) => unsubscribe())
    bridges.clear()
    // ...and the stores that adopted this one's effects by being read
    effects.forEach(effect => { if (effect.home === effects) releaseAll(effect) })
  }

  storeApi.$on = $on
  storeApi.$onAny = $onAny
  storeApi.$effect = $effect
  storeApi.$dispose = $dispose
  storeApi[ATTACH] = $__attach
  storeApi[HOLDS] = (effect: Effect) => effects.has(effect)

  return reactive
}
// groups the disposers of every $effect created for one rendered subtree
// (an :if branch, an :each item, ...) so the whole subtree's bindings can be
// torn down in one call when that subtree is replaced/removed. `scope.$effect`
// resolves through the prototype chain up to the root store no matter how
// many nested :each scopes sit in between (see renderEach's itemScope)
export type EffectScope = {
  effect: (run: () => void) => void
  // registers an arbitrary cleanup (e.g. destroying a nested component) to
  // run when this subtree is torn down
  onDispose: (fn: Unsubscribe) => void
  // re-runs every effect registered on this scope, nested scopes excluded:
  // how :each tells a reused, repositioned entry's dep-less bindings (the
  // `{{ $index }}`-only case) about their move. Each run tracks its own deps,
  // as a woken one does; callers run it untracked, so none of them land on
  // the list effect that asked
  refresh: () => void
  // re-runs every effect on this scope and on every scope registered with it
  // (see OWNER), tracking each run as if a write had woken it. How a keyed
  // :each row that was handed a new item for the same key updates in place:
  // the loop name is a plain scope var, so nothing it read can wake the
  // bindings, and the deps they hold are the old item's
  rerun: () => void
  // registers this scope with the row owning `scope` as well (see OWNER):
  // slot content's own chain is the parent's, but the slot props it reads
  // come from wherever the child put the <slot>, which can be a keyed row
  ownedBy: (scope: Record<string, any>) => void
  dispose: () => void
}

// `deep` marks every effect this scope creates as forwarding a value wholesale
// rather than reading into it - the prop-sync scope, and nothing else so far.
// See the `deep` flag on $effect
//
// A class rather than an object of closures, and its arrays built on demand,
// because a :each makes one of these *per row*: the closure form allocated the
// two arrays and four closures for every one of them, and a 10,000-row table
// is 70,000 objects that exist to hold, on the common path, three disposers.
// The prototype's methods are shared, and a row that registers nothing (a
// static template) now allocates one object and no arrays at all.
// See RECORD/2026-08-23.where-the-create-time-goes.md
//
// Prototype methods need their receiver: a caller that hands one on as a bare
// function (`runSetupScript(..., fx.effect, ...)` did) must wrap it instead
// (`run => fx.effect(run)`). Both such call sites are in renderComponent
class Scope implements EffectScope {
  // built on first use: `runs` in particular is only ever read by refresh()
  // and rerun(), which only a :each calls - for a row that moved and names a
  // position, or a keyed row handed a new item
  private disposers: Unsubscribe[] | null = null
  private runs: Effect[] | null = null
  // the scopes created under this one's data scope, when this one owns it
  // (see OWNER), and the owners this one registered with - two for slot
  // content written in one keyed row and placed in another (see ownedBy).
  // Neither exists outside a keyed :each row
  private children: Set<Scope> | null = null
  private owners: Scope[] | null = null
  // one options object for the whole scope instead of one per effect - $effect
  // destructures it on entry and keeps nothing. Left undefined on the common
  // path, which is $effect's own fast path
  private options: EffectOptions | undefined

  constructor(private scope: Record<string, any>, deep: boolean) {
    // whatever the scope was handed (slot content is the only thing that sets
    // it today): the stores this scope's effects belong to besides their own
    const alsoWakenBy: Record<string, any>[] | undefined = (scope as any)[ALSO_WAKEN_BY]
    this.options = deep || alsoWakenBy ? { deep, alsoWakenBy } : undefined
    this.ownedBy(scope)
  }

  ownedBy(scope: Record<string, any>) {
    const owner: Scope | undefined = (scope as any)[OWNER]
    if (!owner || this.owners?.includes(owner)) return
    ;(this.owners ??= []).push(owner)
    ;(owner.children ??= new Set()).add(this)
  }

  // the effect record rather than `run`: a re-run through it tracks, so the
  // deps it settles on are the ones the run actually read
  effect(run: () => void) {
    ;(this.disposers ??= []).push(this.scope.$effect(run, this.options))
    ;(this.runs ??= []).push(created!)
  }

  onDispose(fn: Unsubscribe) {
    ;(this.disposers ??= []).push(fn)
  }

  refresh() {
    this.runs?.forEach(effect => effect.run())
  }

  // this scope's own effects first, then the scopes under it, in the order
  // they were created - parents before what they rendered, as a write would
  // wake them. Both lists are copied before anything runs: an :if that switches
  // branch disposes one child scope and renders another, already up to date,
  // and a disposed scope has nothing left to run
  rerun() {
    const runs = this.runs ? [...this.runs] : null
    const children = this.children ? [...this.children] : null
    runs?.forEach(effect => { if (this.runs) effect.run() })
    children?.forEach(child => child.rerun())
  }

  dispose() {
    // detached before draining, not copied out of the way with splice(0): a
    // disposer that registers another one is as lost either way, and the copy
    // was an array per row on the teardown path
    const disposers = this.disposers
    this.disposers = null
    this.runs = null
    this.children = null
    this.owners?.forEach(owner => owner.children?.delete(this))
    this.owners = null
    if (disposers) for (let i = 0; i < disposers.length; i++) disposers[i]()
  }
}

export const createEffectScope = (scope: Record<string, any>, deep = false): EffectScope => new Scope(scope, deep)

// a derived value: `get`'s result on `.value`, recomputed whenever anything it
// read changes - in any store, the way any effect is woken. What comes back is
// a store, so it does everything one does (passed as a prop, held in another
// store and bridged there, $on("value")), seen through a read-only view: a
// write would be overwritten by the next recompute, so it is refused aloud
// instead (see RECORD/2026-10-01.computed.md)
export type Computed<T> = ReactiveDeepData<{ readonly value: T }>

// brings a $computed up to date in the middle of a batch: first the ones it
// read, then itself if it is pending. `seen`: two may read the same third one
type Settle = (seen: Set<Settle>) => void

// where the $computed that is running notes the ones it reads
let computing: Set<Settle> | null = null

export const $computed = <T>(get: () => T): Computed<T> => {
  const box = $reactive({ value: undefined as T })
  // The effect that computes lives in a store of its own. The paths an effect
  // read don't say of which store they are, so in the box one that read the
  // `value` of another $computed was woken by its own write to `value` -
  // forever, when what it writes is a new object each time
  const source = $reactive({})
  let self: Effect | null = null
  let sources: Set<Settle> = new Set()
  source.$effect(() => {
    self ??= activeEffect
    const outer = computing
    const own = computing = new Set<Settle>()
    let value: T
    try {
      value = get()
    } catch (error) {
      // left to propagate, it would throw out of whatever write woke it -
      // `cart.items.push(x)` failing for code that has nothing to do with it
      console.error("jq79: error in $computed, keeping its last value", error)
      return
    } finally {
      computing = outer
      sources = own
    }
    box.value = value
  })
  const refuse = (_target: object, key: string | symbol): boolean => {
    console.warn(`jq79: a $computed is read-only - the write to ${String(key)} was ignored`)
    return true
  }
  // read while a batch holds it pending - something it depends on was written
  // and it has not recomputed yet - it recomputes now, rather than hand back
  // the value from before the write. Without this, every event handler (which
  // runs in a batch) that writes and then reads what it derives would read the
  // old value. The ones it read go first: when the write is to what *they*
  // read, they are the pending ones, and this one is only once they change.
  // Its own run reading itself is left alone, as is a computed nobody woke
  const settle: Settle = seen => {
    if (activeEffect === self || seen.has(settle)) return
    seen.add(settle)
    sources.forEach(settleSource => settleSource(seen))
    const owner = batched?.get(self!)
    if (!owner) return
    batched!.delete(self!)
    // as the flush would: not if it was disposed while it waited
    if (owner.has(self!)) self!.run()
  }
  const dispose = () => {
    source.$dispose()
    box.$dispose()
  }
  const read = (target: typeof box, key: string | symbol) => {
    if (key === "$dispose") return dispose
    if (key === "value") {
      computing?.add(settle)
      if (batched?.size && self) settle(new Set())
    }
    return (target as any)[key]
  }
  return new Proxy(box, { get: read, set: refuse, deleteProperty: refuse, defineProperty: refuse }) as Computed<T>
}
