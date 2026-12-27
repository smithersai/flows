import { Effect, Option } from "effect"
import { expect, it } from "vitest"
import * as Cache from "../src/CacheStore.ts"
import * as Combined from "../src/CombinedCacheStore.ts"
import { a, b, c, fence, item, local, read, replay } from "./ReplayFixtures.ts"

const seed = Number(process.env.FC_SEED ?? 20261227) >>> 0
function random(offset: number) {
  let state = (seed + offset) >>> 0
  return (size: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor(state / 4294967296 * size)
  }
}

local(
  "all length-three put, record, and evict traces match a first-recording reference model",
  (s) =>
    Effect.gen(function*() {
      for (let trace = 0; trace < 64; trace++) {
        const keyDigest = "trace-" + trace
        const first = { ...a, keyDigest }, second = { ...b, keyDigest }
        let head: Cache.CacheEntry | undefined
        let savedA: Cache.CacheEntry | undefined
        let savedB: Cache.CacheEntry | undefined
        for (let offset = 0; offset < 3; offset++) {
          const op = (trace >> (offset * 2)) & 3
          if (op === 0 || op === 1) {
            const value = op === 0 ? first : second
            const status = !head ? "Inserted" : head === value ? "ExistingSame" : "Conflict"
            expect((yield* s.put(value))._tag).toBe(status)
            head ??= value
            if (op === 0) savedA ??= value
            else savedB ??= value
          } else if (op === 2) {
            const recorded = { ...second, result: "historical" }
            yield* s.record!(recorded)
            savedB ??= recorded
          } else {
            expect(yield* s.evict(keyDigest)).toBe(head !== undefined)
            head = undefined
          }
        }
        expect(yield* read(s, first)).toEqual(head)
        expect(yield* replay(s, first)).toEqual(savedA ?? head)
        expect(yield* replay(s, second)).toEqual(savedB ?? head)
      }
    })
)

local("all two-run, two-event eviction pairs require both coordinates to match", (s) =>
  Effect.gen(function*() {
    const values = [a, b, c, { ...c, recordedEventSeq: b.recordedEventSeq }]
    for (const stored of values) {
      for (const requested of values) {
        const e = { ...stored, keyDigest: "pair-" + values.indexOf(stored) + "-" + values.indexOf(requested) }
        yield* s.put(e)
        expect(yield* s.evict(e.keyDigest, fence(requested))).toBe(stored === requested)
        expect(yield* read(s, e)).toEqual(stored === requested ? undefined : e)
        expect(yield* replay(s, e)).toEqual(e)
      }
    }
  }))

it("the complete publication outcome table preserves the local verdict and suppresses ineligible writes", () => {
  const outcomes = ["Inserted", "ExistingSame", "Conflict"] as const
  for (const publication of ["inline", "deferred"] as const) {
    for (const left of outcomes) {
      for (const right of outcomes) {
        let writes = 0
        const combined = Combined.make({
          publication,
          local: Cache.makeNoop({ put: () => Effect.succeed({ _tag: left }) }),
          remote: Cache.makeNoop({
            put: () =>
              Effect.sync(() => {
                writes++
                return { _tag: right }
              })
          })
        })
        expect(Effect.runSync(combined.put(a))._tag).toBe(left)
        expect(writes).toBe(publication === "inline" && left !== "Conflict" ? 1 : 0)
      }
    }
  }
})

it("all replay-routing combinations select ledger, head, or no write-back", () => {
  for (const ledger of [false, true]) {
    for (const query of [undefined, a, b, c]) {
      for (const row of [a, b, c]) {
        const writes: string[] = []
        const store = Combined.make({
          local: Cache.makeNoop({
            get: () => Effect.succeed(Option.none()),
            put: () =>
              Effect.sync(() => {
                writes.push("put")
                return { _tag: "Inserted" } as const
              }),
            ...(ledger
              ? {
                record: () =>
                  Effect.sync(() => {
                    writes.push("record")
                  })
              }
              : {})
          }),
          remote: Cache.makeNoop({ get: () => Effect.succeed(Option.some(row)) })
        })
        expect(Effect.runSync(query ? replay(store, query) : read(store))).toEqual(row)
        expect(writes).toEqual(query !== row ? ["put"] : ledger ? ["record"] : [])
      }
    }
  }
})

local(
  "seeded revisions of each same-key event preserve the first recorded value across head churn",
  (s) =>
    Effect.gen(function*() {
      const next = random(1)
      const history = new Map<number, Cache.CacheEntry>()
      for (let i = 0; i < 64; i++) {
        const event = next(8)
        const candidate = item({ recordedEventSeq: event, result: [i, next(10)] })
        if (next(2)) yield* s.put(candidate)
        else yield* s.record!(candidate)
        if (!history.has(event)) history.set(event, candidate)
        if (next(3) === 0) yield* s.evict(a.keyDigest)
        expect(yield* replay(s, candidate)).toEqual(history.get(event))
      }
    })
)

local("seeded interleaved keys agree with independent first-writer head slots", (s) =>
  Effect.gen(function*() {
    const next = random(2)
    const heads = new Map<string, Cache.CacheEntry>()
    for (let i = 0; i < 96; i++) {
      const keyDigest = "key" + next(6)
      const candidate = item({ keyDigest, recordedEventSeq: i, result: next(3) })
      if (next(4) === 0) {
        expect(yield* s.evict(keyDigest)).toBe(heads.delete(keyDigest))
      } else {
        const head = heads.get(keyDigest)
        const outcome = yield* s.put(candidate)
        expect(outcome._tag).toBe(!head ? "Inserted" : head.result === candidate.result ? "ExistingSame" : "Conflict")
        if (!head) heads.set(keyDigest, candidate)
      }
      expect(yield* read(s, candidate)).toEqual(heads.get(keyDigest))
    }
  }))

local("seeded permutations of nested JSON maps preserve result agreement across events", (s) =>
  Effect.gen(function*() {
    const next = random(3)
    const fields = Array.from({ length: 10 }, (_, i) => ["field-" + i, { n: i, list: [null, i, false] }] as const)
    yield* s.put(item({ result: Object.fromEntries(fields) }))
    for (let i = 1; i <= 32; i++) {
      const pool = [...fields]
      const shuffled = []
      while (pool.length) shuffled.push(pool.splice(next(pool.length), 1)[0]!)
      const candidate = item({ recordedEventSeq: i, result: Object.fromEntries(shuffled) })
      expect((yield* s.put(candidate))._tag).toBe("ExistingSame")
      expect(yield* replay(s, candidate)).toEqual(candidate)
    }
  }))

local("seeded JSON trees preserve value types across both SQLite columns", (s) =>
  Effect.gen(function*() {
    const next = random(4)
    function tree(depth: number): unknown {
      if (!depth) return [null, next(100), Boolean(next(2)), "文 " + next(10)][next(4)]
      return next(2) ? [tree(depth - 1), tree(depth - 1)] : { left: tree(depth - 1), right: tree(depth - 1) }
    }
    for (let i = 0; i < 24; i++) {
      const candidate = item({ keyDigest: "json-" + i, result: tree(3), meta: tree(2) })
      yield* s.put(candidate)
      expect(yield* read(s, candidate)).toStrictEqual(candidate)
    }
  }))
