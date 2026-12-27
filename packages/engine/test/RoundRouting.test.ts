import { describe, expect, it } from "@effect/vitest"
import { DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Deferred, Effect, Exit, Option, Schema } from "effect"
import { FlowEngine } from "../src/index.ts"
import { withCrypto } from "./Crypto.ts"
import {
  answer,
  child,
  declaration,
  finish,
  gate,
  handoff,
  memory,
  root,
  type Runtime,
  start,
  waitFor
} from "./memoryCases.ts"

const target = Flow.make("routing/target", {
  payload: { label: Schema.NonEmptyString, count: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(3))) },
  success: Schema.String,
  body: () => Node.succeed("")
})
const route = (flow: string, payload: unknown = {}) =>
  Effect.gen(function*() {
    const instance = yield* FlowRuntime.FlowInstance
    instance.handoff = new Flow.Handoff({ flow, payload })
    return "ignored"
  })
const invoke = (rt: Runtime, executionId: string) => rt.execute(root, { executionId, payload: {} })

describe("Handoff settlement", () => {
  it.effect("keeps the root poll at its handoff after an attached caller receives the final value", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => handoff)
      yield* rt.register(child, () => Effect.succeed("terminal"))
      expect(yield* invoke(rt, "answer")).toBe("terminal")
      expect(Option.getOrThrow(yield* rt.poll(root, "answer"))).toMatchObject({
        _tag: "Handoff",
        flow: child._tag,
        payload: {}
      })
    }))))
  it.effect("decodes default fields using the receiving declaration", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => route(target._tag, { label: "draft" }))
      yield* rt.register(target, (p) => Effect.succeed(p.label + ":" + p.count))
      expect(yield* invoke(rt, "decode")).toBe("draft:3")
    }))))
  it.effect("decodes the same target payload for an autonomous round", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const seen = yield* Deferred.make<number>()
      yield* rt.register(root, () => route(target._tag, { label: "preview", count: 0 }))
      yield* rt.register(target, (p) => Deferred.succeed(seen, p.count).pipe(Effect.as(p.label)))
      yield* start(rt, "zero")
      expect(yield* Deferred.await(seen)).toBe(0)
    }))))
  it.effect("settles a discarded malformed payload at the origin without entering the target", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let calls = 0
      yield* rt.register(root, () => route(target._tag, { label: "" }))
      yield* rt.register(target, () => Effect.sync(() => String(++calls)))
      yield* start(rt, "malformed")
      const done = yield* waitFor(rt, "malformed", "Complete")
      expect(done._tag === "Complete" && Exit.isFailure(done.exit)).toBe(true)
      expect(calls).toBe(0)
    }))))
  it.effect("reuses both settled rounds for a later attached caller", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const seen: string[] = []
      yield* rt.register(root, () => {
        seen.push("root")
        return handoff
      })
      yield* rt.register(child, () => {
        seen.push("child")
        return Effect.succeed("done")
      })
      yield* invoke(rt, "reuse")
      expect(yield* invoke(rt, "reuse")).toBe("done")
      expect(seen).toEqual(["root", "child"])
    }))))
  it.effect("runs the same target independently for different origins", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, (_, id) => route(target._tag, { label: id }))
      yield* rt.register(target, ({ label }) => Effect.succeed(label))
      expect(yield* Effect.all([invoke(rt, "left"), invoke(rt, "right")], { concurrency: 2 })).toEqual([
        "left",
        "right"
      ])
    }))))
  it.effect("reports terminal defects through the original attached invocation", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => handoff)
      yield* rt.register(child, () => Effect.die("target failed"))
      const result = yield* Effect.exit(invoke(rt, "defect"))
      expect(Exit.isFailure(result) && result.cause.toString()).toContain("target failed")
    }))))
  it.effect("retains the failed target separately from the originating handoff", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const id = yield* Deferred.make<string>()
      yield* rt.register(root, () => handoff)
      yield* rt.register(
        child,
        (_, executionId) => Deferred.succeed(id, executionId).pipe(Effect.andThen(Effect.die("target failed")))
      )
      yield* start(rt, "own")
      const end = yield* waitFor(rt, yield* Deferred.await(id), "Complete", child)
      expect(end._tag === "Complete" && Exit.isFailure(end.exit)).toBe(true)
      expect(yield* waitFor(rt, "own", "Handoff")).toMatchObject({ flow: child._tag })
    }))))
  it.effect("can finish an attached handoff after registering its missing target", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      let calls = 0
      yield* rt.register(root, () => {
        calls++
        return handoff
      })
      expect(Exit.isFailure(yield* Effect.exit(invoke(rt, "retry")))).toBe(true)
      yield* rt.register(child, () => Effect.succeed("available"))
      expect(yield* invoke(rt, "retry")).toBe("available")
      expect(calls).toBe(1)
    }))))
  it.effect("restores an outer target's payload decoder when an inner registration closes", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const inner = Flow.make(target._tag, {
        payload: { other: Schema.Number },
        success: Schema.String,
        body: () => Node.succeed("other")
      })
      yield* rt.register(root, () => route(target._tag, { label: "outer" }))
      yield* rt.register(target, ({ label }) => Effect.succeed(label))
      yield* Effect.scoped(rt.register(inner, () => Effect.succeed("inner")))
      expect(yield* invoke(rt, "outer")).toBe("outer")
    }))))
})

describe("Lineage controls", () => {
  it.effect("cancels the active descendant of a discarded root", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const id = yield* Deferred.make<string>()
      yield* rt.register(root, () => handoff)
      yield* rt.register(
        child,
        (_, executionId) => Deferred.succeed(id, executionId).pipe(Effect.andThen(Effect.never))
      )
      yield* start(rt, "cancel")
      const next = yield* Deferred.await(id)
      yield* rt.interrupt(root, "cancel")
      const done = yield* waitFor(rt, next, "Complete", child)
      expect(done._tag === "Complete" && Exit.isFailure(done.exit)).toBe(true)
    }))))
  it.effect("does not revisit completed target work on repeated root resumes", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const id = yield* Deferred.make<string>()
      let calls = 0
      yield* rt.register(root, () => handoff)
      yield* rt.register(child, (_, executionId) => {
        calls++
        return Deferred.succeed(id, executionId).pipe(Effect.as("done"))
      })
      yield* start(rt, "stable")
      yield* waitFor(rt, yield* Deferred.await(id), "Complete", child)
      yield* rt.resume(root, "stable")
      yield* rt.resume(root, "stable")
      expect(calls).toBe(1)
    }))))
  it.effect("resumes through multiple discarded handoffs without repeating intermediate work", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const middle = declaration("middle")
      const id = yield* Deferred.make<string>()
      let visits = 0
      let drives = 0
      yield* rt.register(root, () => route(middle._tag))
      yield* rt.register(middle, () => {
        visits++
        return handoff
      })
      yield* rt.register(child, (_, executionId) =>
        Effect.gen(function*() {
          yield* Deferred.succeed(id, executionId)
          if (++drives === 1) return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          return "done"
        }))
      yield* start(rt, "chain")
      const last = yield* Deferred.await(id)
      yield* waitFor(rt, last, "Suspended", child)
      yield* rt.resume(root, "chain")
      expect(answer(yield* waitFor(rt, last, "Complete", child))).toBe("done")
      expect(visits).toBe(1)
    }))))
  it.effect("replays a child deferred under the child's own execution id", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const id = yield* Deferred.make<string>()
      yield* rt.register(root, () => handoff)
      yield* rt.register(
        child,
        (_, executionId) => Deferred.succeed(id, executionId).pipe(Effect.andThen(DurableDeferred.await(gate)))
      )
      yield* finish(rt, "separate", gate, "parent")
      yield* start(rt, "separate")
      const next = yield* Deferred.await(id)
      yield* waitFor(rt, next, "Suspended", child)
      yield* finish(rt, next, gate, "child", child)
      expect(yield* invoke(rt, "separate")).toBe("child")
    }))))
  it.effect("returns a child flow instance with a fresh journal root", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => handoff)
      yield* rt.register(child, (_, id) =>
        Effect.map(FlowRuntime.FlowInstance, (i) => {
          expect(i.executionId).toBe(id)
          expect(i.flow).toBe(child)
          expect(i.lineageId).toBe(id + "/root")
          return id
        }))
      expect(yield* invoke(rt, "journal")).not.toBe("journal")
    }))))
  it.effect("does not forward an unresolved root waiting annotation to its successor", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      yield* rt.register(root, () => FlowRuntime.annotateWaiting({ reason: "manual" }).pipe(Effect.andThen(handoff)))
      yield* rt.register(child, () => Effect.map(FlowRuntime.FlowInstance, (i) => i.waiting?.reason ?? "unset"))
      expect(yield* invoke(rt, "isolated")).toBe("unset")
    }))))
  it.effect("preserves typed failure data across the target boundary", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const failed = Flow.make("routing/failed", {
        payload: {},
        success: Schema.String,
        error: Schema.String,
        body: () => Node.succeed("")
      })
      const origin = Flow.make("routing/caller", {
        payload: {},
        success: Schema.String,
        error: Schema.String,
        body: () => Node.succeed("")
      })
      yield* rt.register(failed, () => Effect.fail("invalid"))
      yield* rt.register(origin, () => route(failed._tag))
      expect(yield* Effect.flip(rt.execute(origin, { executionId: "typed", payload: {} }))).toBe("invalid")
    }))))
  it.effect("rejects a target whose execution id is already assigned to an unrelated flow", () =>
    withCrypto(memory(Effect.gen(function*() {
      const rt = yield* FlowRuntime.FlowRuntime
      const foreign = declaration("foreign")
      yield* rt.register(root, () => handoff)
      yield* rt.register(child, () => Effect.succeed("unexpected"))
      yield* rt.register(foreign, () => Effect.succeed("foreign"))
      const occupied = yield* FlowEngine.Round.executionId({ lineageId: "occupied", ordinal: 1 })
      yield* rt.execute(foreign, { executionId: occupied, payload: {} })
      const result = yield* Effect.exit(invoke(rt, "occupied"))
      expect(Exit.isFailure(result) && result.cause.toString()).toContain(foreign._tag)
      expect(answer(yield* waitFor(rt, occupied, "Complete", foreign))).toBe("foreign")
    }))))
})
