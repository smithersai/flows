import { Context, Effect, Layer } from "effect"
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { expect, it } from "vitest"
import { EngineStore, FlowRuntime, Kernel, RunStore } from "../src/index.ts"
import * as NodeRuntime from "../src/NodeRuntime.ts"
import { boundary, config, database, host, sandbox, storage } from "./nodeFixture.ts"

class Ready extends Context.Service<Ready, string>()("test/flows/Ready") {}
const runs = RunStore.RunStore.RunStore
const workspace = Kernel.Workspace.Workspace
const boot = <A, E, R>(file: string, registration: Layer.Layer<A, E, R>) =>
  NodeRuntime.layer(config(file), boundary, sandbox, registration).pipe(Layer.provide(host))

it("constructing make defers registration and opening the file until the caller runs it", (task) => {
  const file = database(task)
  let calls = 0
  NodeRuntime.make(
    config(file),
    boundary,
    sandbox,
    Layer.effectDiscard(Effect.sync(() => {
      calls++
    }))
  )
  expect([calls, existsSync(file)]).toEqual([0, false])
})

it("make exposes the registration service in its returned context", async (task) => {
  const file = database(task)
  const registration = Layer.effect(Ready, Effect.map(workspace, (w) => w.root))
  const root = await Effect.runPromise(
    NodeRuntime.make(config(file), boundary, sandbox, registration).pipe(
      Effect.map((ctx) => Context.get(ctx, Ready)),
      Effect.provide(host),
      Effect.scoped
    )
  )
  expect(root).toBe(dirname(file))
})

it("registration can query a fully migrated run store before the caller starts", async (task) => {
  const file = database(task)
  const register = Layer.effectDiscard(Effect.flatMap(runs, (r) => r.create("startup", "{}")))
  const row = await Effect.runPromise(
    Effect.flatMap(runs, (r) => r.get("startup")).pipe(Effect.provide(boot(file, register)))
  )
  expect(row.status).toBe("pending")
})

it("the runtime registered against is the one exposed by the layer", async (task) => {
  const file = database(task)
  let captured: unknown
  const register = Layer.effectDiscard(Effect.map(FlowRuntime.FlowRuntime, (service) => {
    captured = service
  }))
  const actual = await Effect.runPromise(FlowRuntime.FlowRuntime.pipe(Effect.provide(boot(file, register))))
  expect(actual).toBe(captured)
})

it("the boundary can acquire resources under the configured workspace", async (task) => {
  const file = database(task)
  let root: string | undefined
  const capture = Layer.effectDiscard(Effect.map(workspace, (w) => {
    root = w.root
  }))
  const app = NodeRuntime.layer(config(file), Layer.merge(boundary, capture), sandbox, Layer.empty)
  await Effect.runPromise(Effect.void.pipe(Effect.provide(app), Effect.provide(host)))
  expect(root).toBe(dirname(file))
})

it("a sandbox extension can depend on migrated storage before registration", async (task) => {
  const file = database(task)
  const acquire = Layer.effectDiscard(Effect.flatMap(runs, (r) => r.create("sandbox", "{}")))
  const register = Layer.effect(
    Ready,
    Effect.gen(function*() {
      const store = yield* runs
      return (yield* store.get("sandbox")).runId
    })
  )
  const app = NodeRuntime.layer(config(file), boundary, Layer.merge(sandbox, acquire), register)
  expect(await Effect.runPromise(Ready.pipe(Effect.provide(app), Effect.provide(host)))).toBe("sandbox")
})

it("registration sees the caller's exact boundary and sandbox instances", async (task) => {
  const file = database(task)
  const services = Effect.gen(function*() {
    return [yield* EngineStore.StepBoundary.StepBoundary, yield* EngineStore.WorkspaceSandbox.WorkspaceSandbox] as const
  })
  let captured: readonly unknown[] = []
  const register = Layer.effectDiscard(Effect.map(services, (pair) => {
    captured = pair
  }))
  const [first, second] = await Effect.runPromise(services.pipe(Effect.provide(boot(file, register))))
  expect(first).toBe(captured[0])
  expect(second).toBe(captured[1])
})

it("a failed boundary prevents any registration", async (task) => {
  const failure = new Error("boundary")
  let registered = false
  const register = Layer.effectDiscard(Effect.sync(() => {
    registered = true
  }))
  const app = NodeRuntime.layer(
    config(database(task)),
    Layer.effect(EngineStore.StepBoundary.StepBoundary, Effect.fail(failure)),
    sandbox,
    register
  )
  expect(await Effect.runPromise(Effect.void.pipe(Effect.provide(app), Effect.provide(host), Effect.flip))).toBe(
    failure
  )
  expect(registered).toBe(false)
})

it("a failed sandbox prevents the application from receiving a partial runtime", async (task) => {
  const failure = new Error("sandbox")
  let reached = false
  const app = NodeRuntime.layer(
    config(database(task)),
    boundary,
    Layer.effect(EngineStore.WorkspaceSandbox.WorkspaceSandbox, Effect.fail(failure)),
    Layer.empty
  )
  const use = Effect.sync(() => {
    reached = true
  })
  expect(await Effect.runPromise(use.pipe(Effect.provide(app), Effect.provide(host), Effect.flip))).toBe(failure)
  expect(reached).toBe(false)
})

it("registration finalizers can still read the store before database shutdown", async (task) => {
  const file = database(task)
  const events: string[] = []
  const register = Layer.effectDiscard(Effect.gen(function*() {
    const store = yield* runs
    yield* Effect.addFinalizer(() =>
      store.get("written").pipe(
        Effect.map((row) => {
          events.push(row.runId)
        }),
        Effect.orDie
      )
    )
  }))
  await Effect.runPromise(
    Effect.flatMap(runs, (r) => r.create("written", "{}")).pipe(Effect.provide(boot(file, register)))
  )
  expect(events).toEqual(["written"])
})

it("application failure closes its registration scope exactly once", async (task) => {
  const file = database(task)
  let active = 0
  const registration = Layer.effectDiscard(Effect.acquireRelease(
    Effect.sync(() => {
      active++
    }),
    () =>
      Effect.sync(() => {
        active--
      })
  ))
  const failure = new Error("consumer")
  const use = Effect.gen(function*() {
    expect(active).toBe(1)
    return yield* Effect.fail(failure)
  })
  expect(await Effect.runPromise(use.pipe(Effect.provide(boot(file, registration)), Effect.flip))).toBe(failure)
  expect(active).toBe(0)
})

it("two consumers of the same layer share a single registration per scope", async (task) => {
  let calls = 0
  const app = boot(database(task), Layer.effect(Ready, Effect.sync(() => String(++calls))))
  const merged = Layer.merge(app, app)
  expect(await Effect.runPromise(Ready.pipe(Effect.provide(merged)))).toBe("1")
  expect(calls).toBe(1)
})

it("reusing the layer description in a fresh scope rebuilds registrations", async (task) => {
  let calls = 0
  const app = boot(database(task), Layer.effect(Ready, Effect.sync(() => String(++calls))))
  const use = Ready.pipe(Effect.provide(app))
  expect(await Effect.runPromise(use)).toBe("1")
  expect(await Effect.runPromise(use)).toBe("2")
})

it("a plain storage reader observes a registration write after clean shutdown", async (task) => {
  const file = database(task)
  const register = Layer.effectDiscard(Effect.flatMap(runs, (r) => r.create("startup", "{\"ready\":true}")))
  await Effect.runPromise(Effect.void.pipe(Effect.provide(boot(file, register))))
  const row = await Effect.runPromise(Effect.flatMap(runs, (r) => r.get("startup")).pipe(Effect.provide(storage(file))))
  expect(row.stateJson).toBe("{\"ready\":true}")
})

it("an idle runtime has no previous owner to ask about", async (task) => {
  const file = database(task)
  let probes = 0
  const app = NodeRuntime.layer(
    {
      ...config(file),
      isAlive: () =>
        Effect.sync(() => {
          probes++
          return false
        })
    },
    boundary,
    sandbox,
    Layer.empty
  )
  await Effect.runPromise(FlowRuntime.FlowRuntime.pipe(Effect.provide(app), Effect.provide(host)))
  expect(probes).toBe(0)
})
