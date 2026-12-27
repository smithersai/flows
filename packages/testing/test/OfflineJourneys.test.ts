import { Flow, Node, Placement } from "@smthrs/core"
import { Effect, Schema, Stream } from "effect"
import { assertNoDivergence } from "../src/Divergence.ts"
import type { StepSpec } from "../src/EngineSubject.ts"
import { decode } from "../src/Fixture.ts"
import { expectJournal } from "../src/JournalAssertions.ts"
import { make, makeStore } from "../src/MemoryEngine.ts"
import { planOf } from "../src/Plan.ts"
import { expectPlan } from "../src/PlanAssertions.ts"
import * as RecordedModel from "../src/RecordedModel.ts"
import { ciGrade, suite } from "../src/ScoreGate.ts"
import { expect, it } from "../src/Vitest.ts"

const request = { system: [], messages: [], params: {}, tools: [], modelId: "offline" }
const step = (key: string, run: (input: unknown) => Effect.Effect<unknown, unknown>): StepSpec => ({
  kind: "step",
  key,
  run,
  sealed: false
})
const engine = () => Effect.flatMap(makeStore(), (store) => make(store))

it.scoped("records a decoded response and feeds its text to the next step", () =>
  Effect.gen(function*() {
    const fixture = yield* decode({
      calls: [{
        model: "offline",
        request,
        events: [
          { type: "text-delta", id: "t", text: "one" },
          { type: "text-delta", id: "t", text: " two" },
          { type: "settle", stopReason: "stop" }
        ]
      }]
    })
    const replay = yield* RecordedModel.make(fixture)
    const subject = yield* engine()
    const flow = {
      name: "compose",
      steps: [
        step("draft", () =>
          Stream.runCollect(replay.model.stream(request)).pipe(Effect.map((events) =>
            events.map((e) =>
              e.type === "text-delta" ? e.text : ""
            ).join("")
          ))),
        step("publish", (value) => Effect.succeed({ text: value, idempotencyKey: "draft-1" }))
      ]
    }
    const result = yield* subject.run({ flow, payload: null })
    expect(result).toMatchObject({ status: "completed", value: { text: "one two" } })
    const journal = expectJournal(yield* subject.journal(result.executionId))
    yield* journal.executedInOrder(["draft", "publish"])
    yield* journal.effect("publish").idempotencyKey("draft-1")
    expect(yield* replay.controller.unconsumed()).toEqual([])
  }))

it.scoped("turns a recorded interruption into a terminal failure and skips downstream publication", () =>
  Effect.gen(function*() {
    const failure = { code: "transport", message: "offline" } as const
    const replay = yield* RecordedModel.scripted({ request, model: "offline", events: [], failure })
    const subject = yield* engine()
    const flow = {
      name: "report",
      steps: [
        step("model", () => Stream.runCollect(replay.model.stream(request))),
        step("publish", () => Effect.succeed("published"))
      ]
    }
    const result = yield* subject.run({ flow, payload: null })
    expect(result).toMatchObject({ status: "failed", value: failure })
    yield* assertNoDivergence(
      [{ index: 0, kind: "step", stepKey: "model", outcome: "failed", value: failure }],
      yield* subject.journal(result.executionId)
    )
    expect(yield* subject.resume(result.executionId)).toEqual(result)
  }))

it.scoped("consumes one response per evaluation and emits a passing CI report", () =>
  Effect.gen(function*() {
    const reply = (text: string) => ({
      request,
      model: "offline",
      events: [{ type: "text-delta" as const, id: "t", text }]
    })
    const replay = yield* RecordedModel.scripted(reply("one"), reply("two"))
    const report = yield* suite({
      cases: [{ name: "first", input: "one" }, { name: "second", input: "two" }],
      gates: { min: 1 },
      run: ({ name, input }) =>
        Stream.runCollect(replay.model.stream(request)).pipe(Effect.map((events) => [{
          kind: "score" as const,
          case: name,
          stepKey: "reply",
          scorer: "exact",
          value: Number(events.some((e) => e.type === "text-delta" && e.text === input))
        }]))
    })
    expect(ciGrade(report).exitCode).toBe(0)
    expect(yield* replay.controller.unconsumed()).toEqual([])
  }))

it.scoped("grades a missing recording as an environment problem and runs the next case", () =>
  Effect.gen(function*() {
    const replay = yield* RecordedModel.scripted({ request, model: "offline", events: [] })
    const report = yield* suite({
      cases: [{ name: "missing", input: { maxTokens: 1 } }, { name: "known", input: {} }],
      run: ({ name, input }) =>
        Stream.runCollect(replay.model.stream({ ...request, params: input })).pipe(Effect.as([{
          case: name,
          kind: "score" as const,
          scorer: "available",
          value: 1,
          stepKey: "reply"
        }]))
    })
    expect(report.cases.map((c) => c.verdict._tag)).toEqual(["Inconclusive", "Scored"])
    expect(ciGrade(report).exitCode).toBe(5)
    expect(yield* replay.controller.unconsumed()).toEqual([])
  }))

it.scoped("restores a suspended execution from the store in a replacement engine", () =>
  Effect.gen(function*() {
    const store = yield* makeStore()
    const original = yield* make(store)
    let count = 0
    let ready = false
    const flow = {
      name: "restore",
      steps: [
        step("prefix", () => Effect.sync(() => ++count)),
        step("wait", (input) => ready ? Effect.succeed(input) : Effect.interrupt),
        step("finish", (input) => Effect.succeed({ input }))
      ]
    }
    const first = yield* original.run({ flow, payload: "start" })
    expect(first.status).toBe("suspended")
    const before = yield* original.journal(first.executionId)
    ready = true
    const replacement = yield* make(store)
    expect(yield* replacement.resume(first.executionId)).toMatchObject({ status: "completed", value: { input: 1 } })
    const history = expectJournal(yield* replacement.journal(first.executionId))
    yield* assertNoDivergence(before, history.prefix(1))
    yield* history.executedInOrder(["prefix", "wait", "wait", "finish"])
    expect(count).toBe(1)
  }))

it.scoped("cancels a parked step without reviving it on a later resume", () =>
  Effect.gen(function*() {
    const subject = yield* engine()
    const flow = { name: "cancel", steps: [step("hold", () => Effect.interrupt)] }
    const { executionId } = yield* subject.run({ flow, payload: null })
    yield* subject.interrupt(executionId)
    yield* subject.interrupt(executionId)
    expect((yield* subject.resume(executionId)).status).toBe("aborted")
    const entries = yield* subject.journal(executionId)
    expect(entries.map((e) => e.outcome)).toEqual(["suspended", "aborted"])
    yield* expectJournal(entries).terminal("aborted")
  }))

it.scoped("joins a completed submission across engine instances without spending the second recording", () =>
  Effect.gen(function*() {
    const store = yield* makeStore()
    const first = yield* make(store)
    const recording = { request, model: "offline", events: [] }
    const replay = yield* RecordedModel.scripted(recording, recording)
    const options = {
      idempotencyKey: "submit",
      payload: 1,
      flow: {
        name: "run",
        steps: [
          step("collect", () => Stream.runCollect(replay.model.stream(request)))
        ]
      }
    }
    const receipt = yield* first.run(options)
    const next = yield* make(store)
    expect(yield* next.run({ ...options, payload: 2 })).toEqual(receipt)
    expect(yield* replay.controller.unconsumed()).toEqual([recording])
    yield* expectJournal(yield* next.journal(receipt.executionId)).effect("collect").journaledAtMostOnce()
  }))

it.scoped("projects a decoded flow with inherited work scope into assertion-ready plan nodes", () =>
  Effect.gen(function*() {
    const flow = Flow.make({
      input: Schema.String,
      body: (label) =>
        Node.all({
          source: Node.succeed(label),
          review: Node.within(Node.dynamic({ model: "review" }), Placement.client())
        }),
      effects: { mode: "hermetic", tier: "compensable", reads: ["docs"], writes: [], onConflict: "serialize" }
    }).pipe(Flow.within(Placement.local()))
    const plan = yield* planOf(flow, "docs", { key: (n) => n.id })
    const checks = expectPlan(plan)
    yield* checks.edges([["root.all.source", "root"], ["root.all.review", "root"]], { exact: true })
    yield* checks.placement("root.all.source", "flows/core/Placement/Local")
    const review = checks.node("root.all.review")
    yield* review.placement("flows/core/Placement/Client")
    yield* review.declaresEffects([])
    yield* review.tier("compensable")
    yield* review.envelope({
      mode: "hermetic",
      tier: "compensable",
      reads: ["docs"],
      writes: [],
      onConflict: "serialize"
    })
  }))
