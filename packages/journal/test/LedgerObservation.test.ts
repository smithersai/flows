import { Effect, Exit, PubSub } from "effect"
import { expect, it } from "vitest"
import { type Hook, wrap } from "../src/test/Notifying.ts"
import { check, event, other, owner, page, run, save, trim, withHistory } from "./LedgerFixtures.ts"

const listen = (log: string[]): Hook => (op, phase) =>
  Effect.sync(() => {
    log.push(op + "/" + phase)
  })
const execute = Effect.runSync

it("preparing an operation runs neither listener effect nor delegated effect", () => {
  const log: string[] = []
  const wrapped = wrap({ read: () => Effect.sync(() => log.push("body")) }, listen(log))
  const op = wrapped.read()
  expect(log).toEqual([])
  execute(op)
  expect(log).toEqual(["read/before", "body", "read/after"])
})
it("reusing one wrapped Effect value fires an independent pair per execution", () => {
  const log: string[] = []
  const service = wrap({ ready: Effect.void }, listen(log))
  execute(service.ready)
  execute(service.ready)
  expect(log).toEqual(["ready/before", "ready/after", "ready/before", "ready/after"])
})
it("a failed before hook prevents the delegate's effect", () => {
  let count = 0
  const service = wrap({ write: () => Effect.sync(() => ++count) }, () => Effect.die("halt"))
  expect(Exit.isFailure(execute(Effect.exit(service.write())))).toBe(true)
  expect(count).toBe(0)
})
it("a failed after hook leaves a completed operation visible", () => {
  let count = 0
  const service = wrap(
    { write: () => Effect.sync(() => ++count) },
    (_, phase) => phase === "after" ? Effect.die("halt") : Effect.void
  )
  expect(Exit.isFailure(execute(Effect.exit(service.write())))).toBe(true)
  expect(count).toBe(1)
})
it("nested listeners bracket a single underlying call in stack order", () => {
  const log: string[] = []
  const hook = (name: string): Hook => (_, phase) =>
    Effect.sync(() => {
      log.push(name + "/" + phase)
    })
  const service = wrap(wrap({ op: () => Effect.sync(() => log.push("call")) }, hook("inner")), hook("outer"))
  execute(service.op())
  expect(log).toEqual(["outer/before", "inner/before", "call", "inner/after", "outer/after"])
})
it("the same method can return either a synchronous answer or an observable effect", () => {
  const log: string[] = []
  const service = wrap({ get: (cached: boolean) => cached ? 1 : Effect.succeed(2) }, listen(log))
  expect(service.get(true)).toBe(1)
  const op = service.get(false)
  if (typeof op === "number") throw new Error("expected an effect")
  expect(execute(op)).toBe(2)
  expect(log).toEqual(["get/before", "get/after"])
})

check("listener bracketing exposes a failed event inside a failed transaction", (j) =>
  Effect.gen(function*() {
    const log: string[] = []
    const observed = wrap(j, listen(log))
    yield* Effect.flip(observed.transact(observed.emitDurableUnfenced({ ...event(0), eventType: "" })))
    expect(log).toEqual(["transact/before", "emitDurableUnfenced/before"])
  }))
withHistory("both checkpoint hooks receive the actual state and owner in order", (j) =>
  Effect.gen(function*() {
    const calls: unknown[] = []
    const observed = wrap(j, (_, phase, args) =>
      Effect.sync(() => {
        calls.push([phase, ...args])
      }))
    yield* save(observed, 2, "current")
    const request = { runId: run, seq: 2, state: "current" }
    expect(calls).toEqual([["before", request, owner], ["after", request, owner]])
  }))
withHistory(
  "retrying a compacted page from its floor produces an after event only for the successful read",
  (j) =>
    Effect.gen(function*() {
      yield* save(j, 3)
      yield* trim(j, 3)
      const log: string[] = []
      const observed = wrap(j, listen(log))
      const err = yield* Effect.flip(page(observed))
      yield* observed.entries({ runId: run, after: err.checkpointSeq!, limit: 1 })
      expect(log).toEqual(["entries/before", "entries/before", "entries/after"])
    })
)
check("a failed after listener on a committed append allows a safe duplicate retry", (j) =>
  Effect.gen(function*() {
    const sub = yield* j.changes
    const observed = wrap(j, (_, phase) => phase === "after" ? Effect.die("lost response") : Effect.void)
    expect(Exit.isFailure(yield* Effect.exit(observed.emitDurableUnfenced(event(7))))).toBe(true)
    expect((yield* j.emitDurableUnfenced(event(7)))._tag).toBe("Duplicate")
    expect(yield* PubSub.remaining(sub)).toBe(1)
  }))
check(
  "a listener on one wrapper does not observe direct writes through another reference",
  (j) =>
    Effect.gen(function*() {
      const log: string[] = []
      const observed = wrap(j, listen(log))
      yield* j.emitDurableUnfenced(event(2, "a", other))
      expect((yield* page(observed, other)).entries).toHaveLength(1)
      expect(log).toEqual(["entries/before", "entries/after"])
    })
)
