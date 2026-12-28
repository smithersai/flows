import { Effect, Exit, Option } from "effect"
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { expect, it } from "vitest"
import { EngineStore, FlowRuntime, Kernel, RunStore } from "../src/index.ts"
import { database, storage } from "./nodeFixture.ts"

const state = EngineStore.DurableEngineState.DurableEngineState
const runs = RunStore.RunStore.RunStore
const address = { flowName: "dispatch", executionId: "one", deferredName: "accepted" }
const response = { ...address, exit: { result: "sí" }, metadata: { labels: ["local"] }, completedAtMs: 11 }
const timer = { ...address, clockName: "deadline", dueAtMs: 80, completedAtMs: null }

type StorageServices =
  | EngineStore.DurableEngineState.DurableEngineState
  | RunStore.RunStore.RunStore
  | Kernel.Workspace.Workspace
const owner = { hostId: "store", pid: 1, nonce: "dispatch" }
const prepare = Effect.gen(function*() {
  const store = yield* runs
  yield* store.create(address.executionId, "{}")
  const row = yield* store.get(address.executionId)
  expect((yield* store.claimAndOwn(row.runId, row, owner, row.createdAtMs))._tag).toBe("Activated")
})
const open = <A, E>(
  filename: string,
  effect: Effect.Effect<A, E, StorageServices>
) => Effect.runPromise(effect.pipe(Effect.provide(storage(filename)), Effect.scoped))

it("planning storage has no filesystem side effects", (task) => {
  const file = database(task)
  storage(file)
  expect(existsSync(dirname(file))).toBe(false)
})

it("places the workspace in the deeply nested SQLite directory", async (task) => {
  const file = database(task)
  expect((await open(file, Kernel.Workspace.Workspace)).root).toBe(dirname(file))
  expect(existsSync(file)).toBe(true)
})

it("allows maintenance without starting a flow runtime", async (task) => {
  const active = await open(database(task), Effect.serviceOption(FlowRuntime.FlowRuntime))
  expect(Option.isNone(active)).toBe(true)
})

it("persists queued work without acquiring it during migration", async (task) => {
  const file = database(task)
  await open(file, Effect.flatMap(runs, (r) => r.create("one", "{\"n\":2}")))
  expect(await open(file, Effect.flatMap(runs, (r) => r.get("one")))).toMatchObject({
    status: "pending",
    stateJson: "{\"n\":2}",
    owner: null,
    claim: null,
    startedAtMs: null
  })
})

it("does not share run identity between two databases in the same workspace", async (task) => {
  const file = database(task)
  const other = join(dirname(file), "archive.sqlite")
  const save = (text: string) => Effect.flatMap(runs, (r) => r.create("item", JSON.stringify(text)))
  await open(file, save("first"))
  await open(other, save("second"))
  const read = Effect.flatMap(runs, (r) => r.get("item"))
  expect((await open(file, read)).stateJson).toBe("\"first\"")
  expect((await open(other, read)).stateJson).toBe("\"second\"")
})

it("retains parent and round information after a cold reopen", async (task) => {
  const file = database(task)
  const lineage = { parentRunId: "parent", lineageId: "batch", roundOrdinal: 0 }
  await open(
    file,
    Effect.gen(function*() {
      const store = yield* runs
      yield* store.create("parent", "{}")
      yield* store.create("child", "{}", lineage)
    })
  )
  expect(await open(file, Effect.flatMap(runs, (r) => r.get("child")))).toMatchObject(lineage)
})

it("a duplicate run insertion does not overwrite or poison the writer", async (task) => {
  await open(
    database(task),
    Effect.gen(function*() {
      const store = yield* runs
      yield* store.create("one", "1")
      expect(Exit.isFailure(yield* Effect.exit(store.create("one", "2")))).toBe(true)
      yield* store.create("two", "2")
      expect((yield* store.get("one")).stateJson).toBe("1")
      expect((yield* store.get("two")).stateJson).toBe("2")
    })
  )
})

it("a second cancellation request after restart returns the first timestamp", async (task) => {
  const file = database(task)
  await open(
    file,
    Effect.gen(function*() {
      const store = yield* runs
      yield* store.create("one", "{}")
      yield* store.requestCancel("one", 100)
    })
  )
  expect(await open(file, Effect.flatMap(runs, (r) => r.requestCancel("one", 121)))).toEqual({
    _tag: "AlreadyRequested",
    requestedAtMs: 100
  })
})

it("a transaction can roll back a deferred write through the composed writer", async (task) => {
  const file = database(task)
  await open(file, prepare)
  const failed = await open(
    file,
    Effect.gen(function*() {
      const durable = yield* state
      return yield* Effect.flip(
        durable.transaction(Effect.andThen(durable.completeDeferred(response), Effect.fail("abort")))
      )
    })
  )
  expect(failed).toBe("abort")
  expect(await open(file, Effect.flatMap(state, (s) => s.deferred(address)))).toEqual(Option.none())
})

it("keeps the original deferred metadata when a late completion races a restart", async (task) => {
  const file = database(task)
  await open(file, prepare)
  await open(file, Effect.flatMap(state, (s) => s.completeDeferred(response)))
  expect(
    await open(file, Effect.flatMap(state, (s) => s.completeDeferred({ ...response, exit: null, completedAtMs: 17 })))
  ).toEqual({ _tag: "Existing", row: response })
})

it("indexes durable completions by flow, execution and deferred name", async (task) => {
  const file = database(task)
  await open(file, prepare)
  await open(file, Effect.flatMap(state, (s) => s.completeDeferred(response)))
  await open(
    file,
    Effect.gen(function*() {
      const durable = yield* state
      for (const change of [{ executionId: "two" }, { flowName: "other" }, { deferredName: "other" }]) {
        expect(yield* durable.deferred({ ...address, ...change })).toEqual(Option.none())
      }
      expect(yield* durable.deferred(address)).toEqual(Option.some(response))
    })
  )
})

it("storage alone does not fire an overdue clock on open", async (task) => {
  const file = database(task)
  await open(file, prepare)
  await open(file, Effect.flatMap(state, (s) => s.scheduleClock(timer, owner)))
  await open(
    file,
    Effect.gen(function*() {
      const durable = yield* state
      expect(yield* durable.dueClocks(79)).toEqual([])
      expect(yield* durable.dueClocks(80)).toEqual([timer])
    })
  )
})

it("rescheduling an outstanding clock retains its original absolute deadline", async (task) => {
  const file = database(task)
  await open(file, prepare)
  await open(file, Effect.flatMap(state, (s) => s.scheduleClock(timer, owner)))
  expect(await open(file, Effect.flatMap(state, (s) => s.scheduleClock({ ...timer, dueAtMs: 90 }, owner)))).toEqual({
    _tag: "Existing",
    row: timer
  })
})

it("completed clocks leave the sweep set but remain queryable after restart", async (task) => {
  const file = database(task)
  await open(file, prepare)
  await open(
    file,
    Effect.gen(function*() {
      const durable = yield* state
      yield* durable.scheduleClock(timer, owner)
      yield* durable.completeClock(timer, 81)
    })
  )
  await open(
    file,
    Effect.gen(function*() {
      const durable = yield* state
      expect(yield* durable.pendingClocks({ flowName: timer.flowName })).toEqual([])
      expect(yield* durable.clock(timer)).toEqual(Option.some({ ...timer, completedAtMs: 81 }))
    })
  )
})

it("retains both directions of a parent edge on a fresh connection", async (task) => {
  const file = database(task)
  await open(file, Effect.flatMap(state, (s) => s.recordRunParent("child", "parent")))
  await open(
    file,
    Effect.gen(function*() {
      const durable = yield* state
      const edges = yield* durable.runParents("child")
      expect(edges).toMatchObject([{ childId: "child", parentId: "parent" }])
      expect(yield* durable.runChildren("parent")).toEqual(edges)
    })
  )
})

it("cycle checks include parent edges recorded by a previous host", async (task) => {
  const file = database(task)
  await open(file, Effect.flatMap(state, (s) => s.recordRunParent("b", "a")))
  await open(
    file,
    Effect.gen(function*() {
      const durable = yield* state
      yield* durable.recordRunParent("c", "b")
      expect(Exit.isFailure(yield* Effect.exit(durable.recordRunParent("a", "c")))).toBe(true)
      expect(yield* durable.runParents("a")).toEqual([])
    })
  )
})
