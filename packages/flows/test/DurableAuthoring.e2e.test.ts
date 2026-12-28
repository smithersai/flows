import { Effect, Exit, Layer, Option, Schema } from "effect"
import { expect, it } from "vitest"
import { Action, EngineStore, Flow, Interpreter, Plan, RunStore } from "../src/index.ts"
import * as NodeRuntime from "../src/NodeRuntime.ts"
import { boundary, config, database, host, sandbox, storage } from "./nodeFixture.ts"

const { Node } = Plan
const runs = RunStore.RunStore.RunStore
const durable = EngineStore.DurableEngineState.DurableEngineState
const payload = { label: Schema.String }
const Quote = Action.make("workshop/quote", { payload, success: Schema.Number, error: Schema.String })
const Invoice = Flow.make("workshop/invoice", {
  payload,
  success: Schema.Number,
  error: Schema.String,
  body: (input) => Quote.call(input).pipe(Node.map((amount) => amount + 5))
})
const Estimate = Flow.make("workshop/estimate", {
  payload,
  success: Schema.Number,
  error: Schema.String,
  body: (input) =>
    Invoice.call(input).pipe(Node.catch({
      error: Schema.Literal("unlisted"),
      onFailure: () => Node.succeed(0)
    }))
})
const Order = Flow.make("workshop/order", {
  payload,
  success: Schema.Struct({ total: Schema.Number, label: Schema.String }),
  error: Schema.String,
  body: (input) => Node.all({ total: Invoice.child(input), label: Node.succeed(input.label) })
})
const Hold = Flow.make("workshop/hold", {
  payload,
  success: Schema.String,
  body: ({ label }) => Flow.park("review", label)
})
const session = (filename: string, dispatches: string[], amount = 20) => {
  const registration = Layer.mergeAll(
    Interpreter.layer(Invoice),
    Interpreter.layer(Estimate),
    Interpreter.layer(Order),
    Interpreter.layer(Hold)
  ).pipe(
    Layer.provideMerge(Quote.toLayer(({ label }) =>
      Effect.gen(function*() {
        dispatches.push(label)
        if (label === "unlisted" || label === "closed") return yield* Effect.fail(label)
        return amount
      })
    )),
    Layer.provideMerge(Action.layerImplementations)
  )
  return NodeRuntime.layer(config(filename), boundary, sandbox, registration).pipe(Layer.provideMerge(host))
}

const invoice = (executionId: string, label = "wheel") => Invoice.execute({ label }, { executionId })
const finish = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const pollValue = (result: Option.Option<Flow.Result<unknown, unknown>>) =>
  Option.isSome(result) && result.value._tag === "Complete" && Exit.isSuccess(result.value.exit)
    ? result.value.exit.value
    : undefined

it("a reopened host reads the completed price even when the current quote changes", async (task) => {
  const file = database(task)
  const calls: string[] = []
  await finish(invoice("a").pipe(Effect.provide(session(file, calls))))
  const observed = await finish(
    Effect.gen(function*() {
      return [pollValue(yield* Invoice.poll("a")), yield* invoice("b")]
    }).pipe(Effect.provide(session(file, calls, 30)))
  )
  expect(observed).toEqual([25, 35])
  expect(calls).toEqual(["wheel", "wheel"])
})

it("a typed refusal survives shutdown as a failed run and a terminal poll", async (task) => {
  const file = database(task)
  const calls: string[] = []
  expect(await finish(invoice("a", "closed").pipe(Effect.flip, Effect.provide(session(file, calls))))).toBe("closed")
  const result = await finish(
    Effect.gen(function*() {
      const store = yield* runs
      return { status: (yield* store.get("a")).status, poll: yield* Invoice.poll("a") }
    }).pipe(Effect.provide(session(file, calls)))
  )
  expect(result.status).toBe("failed")
  expect(result.poll).toMatchObject({ _tag: "Some", value: { _tag: "Complete", exit: { _tag: "Failure" } } })
  expect(calls).toEqual(["closed"])
})

it("an inline flow's recovered failure persists as a successful estimate", async (task) => {
  const file = database(task)
  const calls: string[] = []
  const quote = Estimate.execute({ label: "unlisted" }, { executionId: "estimate" })
  expect(await finish(quote.pipe(Effect.provide(session(file, calls))))).toBe(0)
  const poll = await finish(Estimate.poll("estimate").pipe(Effect.provide(session(file, calls))))
  expect(pollValue(poll)).toBe(0)
  expect(calls).toEqual(["unlisted"])
})

it("after a rejected job the same worker can settle an independent order", async (task) => {
  const calls: string[] = []
  const actual = await finish(
    Effect.gen(function*() {
      const declined = yield* Effect.flip(invoice("a", "closed"))
      return [declined, yield* invoice("b")]
    }).pipe(Effect.provide(session(database(task), calls)))
  )
  expect(actual).toEqual(["closed", 25])
  expect(calls).toEqual(["closed", "wheel"])
})

it("an order joins a child invoice with the unmodified customer label", async (task) => {
  const calls: string[] = []
  const order = Order.execute({ label: "révision ①" }, { executionId: "customer" })
  expect(await finish(order.pipe(Effect.provide(session(database(task), calls))))).toEqual({
    label: "révision ①",
    total: 25
  })
  expect(calls).toEqual(["révision ①"])
})

it("a storage-only process can inspect the reason and token of a parked job", async (task) => {
  const file = database(task)
  const ticket = Hold.execute({ label: "case-10" }, { executionId: "hold", discard: true })
  expect(await finish(ticket.pipe(Effect.provide(session(file, []))))).toBe("hold")
  const waiting = await finish(Effect.flatMap(durable, (s) => s.waiting("hold")).pipe(Effect.provide(storage(file))))
  expect(waiting).toMatchObject({ _tag: "Some", value: { reason: "review", token: "case-10" } })
})

it("a second worker distinguishes an outstanding hold from a completed invoice", async (task) => {
  const file = database(task)
  const calls: string[] = []
  await finish(
    Effect.gen(function*() {
      yield* Hold.execute({ label: "qty" }, { executionId: "hold", discard: true })
      yield* invoice("paid")
    }).pipe(Effect.provide(session(file, calls)))
  )
  await finish(
    Effect.gen(function*() {
      expect(yield* Hold.poll("hold")).toMatchObject({ _tag: "Some", value: { _tag: "Suspended" } })
      expect(pollValue(yield* Invoice.poll("paid"))).toBe(25)
    }).pipe(Effect.provide(session(file, calls)))
  )
})

it("equal requests can be submitted independently using application-scoped execution IDs", async (task) => {
  const file = database(task)
  const calls: string[] = []
  const submit = Invoice.execute({ label: "seat" })
  for (const id of ["store-a", "store-b"]) {
    await finish(
      submit.pipe(
        Effect.provide(session(file, calls)),
        Effect.provide(Flow.layerExecutionIds({ mint: () => Effect.succeed(id) }))
      )
    )
  }
  const rows = await finish(
    Effect.gen(function*() {
      const store = yield* runs
      return [(yield* store.get("store-a")).status, (yield* store.get("store-b")).status]
    }).pipe(Effect.provide(storage(file)))
  )
  expect(rows).toEqual(["completed", "completed"])
  expect(calls).toEqual(["seat", "seat"])
})

it("an explicit execution ID bypasses the host's ambient minting service", async (task) => {
  let minted = 0
  const run = invoice("manual").pipe(
    Effect.provide(session(database(task), [])),
    Effect.provide(Flow.layerExecutionIds({
      mint: () =>
        Effect.sync(() => {
          minted++
          return "ambient"
        })
    }))
  )
  expect(await finish(run)).toBe(25)
  expect(minted).toBe(0)
})

it("a malformed request leaves its chosen execution ID available for correction", async (task) => {
  const calls: string[] = []
  const result = await finish(
    Effect.gen(function*() {
      const bad = yield* Effect.flip(invoice("a", 34 as unknown as string))
      expect(bad).toMatchObject({ _tag: "SchemaError" })
      return yield* invoice("a")
    }).pipe(Effect.provide(session(database(task), calls)))
  )
  expect(result).toBe(25)
  expect(calls).toEqual(["wheel"])
})
