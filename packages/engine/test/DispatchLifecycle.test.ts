import { describe, expect, it } from "@effect/vitest"
import { Action, DurableDeferred, FlowRuntime } from "@smthrs/flow"
import { Effect, Exit, Schema } from "effect"
import { FlowEngine } from "../src/index.ts"
import { withCrypto } from "./Crypto.ts"
import { finish, gate, memory, root } from "./memoryCases.ts"

type Instance = FlowRuntime.FlowInstance["Service"]
type Runtime = FlowRuntime.FlowRuntime["Service"]
type Boundary = FlowEngine.SnapshotBoundary["Service"]
const using = <A, E, R>(body: (rt: Runtime, instance: Instance) => Effect.Effect<A, E, R>) => {
  const instance = FlowEngine.makeInstance(root, "dispatch")
  return memory(
    Effect.flatMap(FlowRuntime.FlowRuntime, (rt) => body(rt, instance)).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, instance)
    )
  )
}
const boundary = (overrides: Partial<Boundary> = {}) =>
  FlowEngine.SnapshotBoundary.of({
    snapshot: () => Effect.succeed("snapshot"),
    restore: () => Effect.void,
    diff: () => Effect.void,
    ...overrides
  })
const step = (execute: Effect.Effect<number, string> = Effect.succeed(1)) =>
  Action.make({
    name: "dispatch/update",
    tier: "compensable",
    success: Schema.Number,
    error: Schema.String,
    metadata: { task: "update" },
    execute
  })
const attempt = Effect.map(Action.CurrentAttempt, (n) => n)

describe("Compensable dispatch", () => {
  it.effect("reports the execution and declared metadata to the snapshot service", () =>
    withCrypto(using((rt) =>
      Effect.gen(function*() {
        const captures: FlowEngine.SnapshotBoundaryOptions[] = []
        const service = boundary({ snapshot: (opts) => Effect.sync(() => captures.push(opts)) })
        yield* rt.actionExecute(step(), 1).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, service))
        expect(captures).toHaveLength(1)
        expect(captures[0]?.flow).toBe(root)
        expect(captures[0]).toMatchObject({ executionId: "dispatch", attempt: 1, metadata: { task: "update" } })
      })
    )))
  it.effect("passes the original snapshot object and options to diff", () =>
    withCrypto(using((rt) =>
      Effect.gen(function*() {
        const handle = { version: 1 }
        let saved: FlowEngine.SnapshotBoundaryOptions | undefined
        const service = boundary({
          snapshot: (opts) =>
            Effect.sync(() => {
              saved = opts
              return handle
            }),
          diff: (value, options) =>
            Effect.sync(() => {
              expect(value).toBe(handle)
              expect(options).toEqual(saved)
            })
        })
        yield* rt.actionExecute(step(), 1).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, service))
        expect(saved).toBeDefined()
      })
    )))
  it.effect("keeps the action result independent of a diff payload", () =>
    withCrypto(using((rt) =>
      Effect.gen(function*() {
        const service = boundary({ diff: () => Effect.succeed({ summary: "changed" }) })
        const result = yield* rt.actionExecute(step(Effect.succeed(8)), 1).pipe(
          Effect.provideService(FlowEngine.SnapshotBoundary, service)
        )
        expect(result._tag === "Complete" && Exit.isSuccess(result.exit) && result.exit.value).toBe(8)
      })
    )))
  it.effect("retains the typed error when diff succeeds after failure", () =>
    withCrypto(using((rt) =>
      Effect.gen(function*() {
        let diffs = 0
        const service = boundary({ diff: () => Effect.sync(() => ++diffs) })
        const result = yield* rt.actionExecute(step(Effect.fail("invalid")), 1).pipe(
          Effect.provideService(FlowEngine.SnapshotBoundary, service)
        )
        if (result._tag !== "Complete") throw new Error("Expected failure")
        expect(yield* Effect.flip(result.exit)).toBe("invalid")
        expect(diffs).toBe(1)
      })
    )))
  it.effect("diffs the attempt even after a defect in the action", () =>
    withCrypto(using((rt) =>
      Effect.gen(function*() {
        const events: string[] = []
        const action = step(Effect.sync(() => {
          events.push("body")
          throw new Error("defect")
        }))
        const service = boundary({ diff: () => Effect.sync(() => events.push("diff")) })
        const result = yield* rt.actionExecute(action, 1).pipe(
          Effect.provideService(FlowEngine.SnapshotBoundary, service)
        )
        expect(events).toEqual(["body", "diff"])
        expect(result._tag === "Complete" && Exit.isFailure(result.exit)).toBe(true)
      })
    )))
  it.effect("does not restore a nonexistent snapshot when starting at a later attempt", () =>
    withCrypto(using((rt) =>
      Effect.gen(function*() {
        const service = boundary({ restore: () => Effect.die("unexpected restore") })
        const result = yield* rt.actionExecute(step(attempt), 4).pipe(
          Effect.provideService(FlowEngine.SnapshotBoundary, service)
        )
        expect(result._tag === "Complete" && Exit.isSuccess(result.exit) && result.exit.value).toBe(4)
      })
    )))
  it.effect("replaces the restore point after each failed attempt", () =>
    withCrypto(using(() =>
      Effect.gen(function*() {
        const restored: unknown[] = []
        const service = boundary({
          snapshot: (options) => Effect.succeed("v" + options.attempt),
          restore: (value) =>
            Effect.sync(() => {
              restored.push(value)
            })
        })
        const action = step(
          Effect.flatMap(Action.CurrentAttempt, (n) => n < 3 ? Effect.fail("retry") : Effect.succeed(n))
        )
        expect(
          yield* Action.retry(action, { times: 2 }).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, service))
        ).toBe(3)
        expect(restored).toEqual(["v1", "v2"])
      })
    )))
  it.effect("restores a present but undefined snapshot handle", () =>
    withCrypto(using(() =>
      Effect.gen(function*() {
        const restored: unknown[] = []
        const service = boundary({
          snapshot: () => Effect.void,
          restore: (value) =>
            Effect.sync(() => {
              restored.push(value)
            })
        })
        const action = step(
          Effect.flatMap(Action.CurrentAttempt, (n) => n === 1 ? Effect.fail("retry") : Effect.succeed(n))
        )
        yield* Action.retry(action, { times: 1 }).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, service))
        expect(restored).toEqual([undefined])
      })
    )))
  it.effect("keeps unsealed sibling snapshots independent", () =>
    withCrypto(using((rt, instance) =>
      Effect.gen(function*() {
        let snapshot = 0
        const service = boundary({ snapshot: () => Effect.sync(() => ++snapshot) })
        yield* rt.actionExecute(step(), 1).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, service))
        yield* rt.actionExecute(step(), 1).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, service))
        expect([...instance.actionState.snapshots.values()]).toEqual([1, 2])
      })
    )))
  it.effect("does not snapshot sealed work even when a boundary is installed", () =>
    withCrypto(using((rt, instance) =>
      Effect.gen(function*() {
        const action = Action.make({ name: "read", success: Schema.Number, execute: Effect.succeed(2) })
        const service = boundary({ snapshot: () => Effect.die("unexpected snapshot") })
        yield* rt.actionExecute(action, 1).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, service))
        expect(instance.actionState.snapshots.size).toBe(0)
      })
    )))
})

describe("Dispatch instance isolation", () => {
  it.effect("supplies a distinct action instance with the same execution and lineage", () =>
    withCrypto(using((rt, instance) =>
      Effect.gen(function*() {
        let seen: Instance | undefined
        const action = Action.make({
          name: "inspect",
          success: Schema.Void,
          execute: Effect.map(FlowRuntime.FlowInstance, (i) => {
            seen = i
          })
        })
        yield* rt.actionExecute(action, 1)
        expect(seen).not.toBe(instance)
        expect(seen).toMatchObject({ executionId: "dispatch", lineageId: "dispatch/root" })
      })
    )))
  it.effect("seeds a dispatch with its caller's waiting classification", () =>
    withCrypto(using((rt, instance) =>
      Effect.gen(function*() {
        instance.waiting = { reason: "approval", token: "request" }
        const action = Action.make({
          name: "wait",
          success: Schema.String,
          execute: Effect.map(FlowRuntime.FlowInstance, (i) => i.waiting?.token ?? "missing")
        })
        const result = yield* rt.actionExecute(action, 1)
        expect(result._tag === "Complete" && Exit.isSuccess(result.exit) && result.exit.value).toBe("request")
      })
    )))
  it.effect("propagates consumption of a resolved wait back to the caller", () =>
    withCrypto(using((rt, instance) =>
      Effect.gen(function*() {
        instance.waiting = { reason: "approval", token: "request" }
        yield* finish(rt, "dispatch")
        const action = Action.make({ name: "consume", success: Schema.String, execute: DurableDeferred.await(gate) })
        yield* rt.actionExecute(action, 1)
        expect(instance.waiting).toBeUndefined()
      })
    )))
  it.effect("keeps a failed dispatch's explicit wait classification", () =>
    withCrypto(using((rt, instance) =>
      Effect.gen(function*() {
        const action = Action.make({
          name: "failed",
          error: Schema.String,
          success: Schema.Void,
          execute: FlowRuntime.annotateWaiting({ reason: "approval", token: "next" }).pipe(
            Effect.andThen(Effect.fail("failed"))
          )
        })
        yield* rt.actionExecute(action, 1)
        expect(instance.waiting).toEqual({ reason: "approval", token: "next" })
      })
    )))
  it.effect("restores the ambient attempt after the dispatch finishes", () =>
    withCrypto(using((rt) =>
      Effect.gen(function*() {
        const before = yield* Action.CurrentAttempt
        const action = Action.make({ name: "retry", success: Schema.Number, execute: attempt })
        const result = yield* rt.actionExecute(action, 5)
        expect(result._tag === "Complete" && Exit.isSuccess(result.exit) && result.exit.value).toBe(5)
        expect(yield* Action.CurrentAttempt).toBe(before)
      })
    )))
  it.effect("releases allocation guards after a snapshot service error", () =>
    withCrypto(using((rt, instance) =>
      Effect.gen(function*() {
        const service = boundary({ snapshot: () => Effect.die("offline") })
        yield* Effect.exit(
          rt.actionExecute(step(), 1).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, service))
        )
        expect(instance.actionState.keylessInFlight.size).toBe(0)
        yield* rt.actionExecute(step(), 1).pipe(Effect.provideService(FlowEngine.SnapshotBoundary, boundary()))
        expect(instance.actionState.snapshots.size).toBe(1)
      })
    )))
  it.effect("releases allocation guards after a suspended action", () =>
    withCrypto(using((rt, instance) =>
      Effect.gen(function*() {
        const action = Action.make({ name: "park", success: Schema.String, execute: DurableDeferred.await(gate) })
        const result = yield* rt.actionExecute(action, 1)
        expect(result._tag).toBe("Suspended")
        expect(instance.actionState.keylessInFlight.size).toBe(0)
      })
    )))
})
