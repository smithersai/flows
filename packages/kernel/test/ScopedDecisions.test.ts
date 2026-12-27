import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber } from "effect"
import * as Sets from "../src/CapabilitySet.ts"
import { GrantStore, type Resolution, type Service } from "../src/GrantStore.ts"
import * as Test from "../src/test/TestGrantStore.ts"
import * as Workspace from "../src/Workspace.ts"
import { a, b, envelope, pa, pb } from "./DecisionFixtures.ts"

const scripted = <E>(script: Resolution[], body: (s: Service) => Effect.Effect<void, E, GrantStore>) =>
  Effect.flatMap(GrantStore, body).pipe(Effect.provide(Test.layerScripted(script)))
it.effect("constructing a check without executing it does not advance the script", () =>
  Effect.scoped(Effect.gen(function*() {
    yield* scripted(["once", "deny"], (s) =>
      Effect.gen(function*() {
        const delayed = s.check(a)
        yield* s.check(b)
        expect(yield* Effect.flip(delayed)).toMatchObject({ capability: a, reason: "permission request denied" })
      }))
  })))

it.effect("a reused effect consumes one new reply per evaluation", () =>
  Effect.scoped(Effect.gen(function*() {
    yield* scripted(["deny", "once"], (s) =>
      Effect.gen(function*() {
        const action = s.check(a)
        expect(yield* Effect.flip(action)).toMatchObject({ reason: "permission request denied" })
        yield* action
        expect(yield* Effect.flip(action)).toMatchObject({ reason: "permission reply script exhausted" })
      }))
  })))

it.effect("scripted run decisions apply to one position without installing live rules", () =>
  Effect.scoped(Effect.gen(function*() {
    yield* scripted(["run", "deny"], (s) =>
      Effect.gen(function*() {
        yield* s.check(a)
        expect(yield* Effect.flip(s.check(a))).toMatchObject({ reason: "permission request denied" })
        expect(yield* s.list).toEqual([])
      }))
  })))

it.effect("a reply to an absent request leaves the next scripted position untouched", () =>
  Effect.scoped(Effect.gen(function*() {
    yield* scripted(["once"], (s) =>
      Effect.gen(function*() {
        expect(yield* Effect.flip(s.reply("unused", "deny"))).toMatchObject({ code: "request_not_found" })
        yield* s.check(a)
      }))
  })))

it.effect("an envelope call on a scripted store leaves the recorded sequence intact", () =>
  Effect.scoped(Effect.gen(function*() {
    yield* scripted(["deny", "once"], (s) =>
      Effect.gen(function*() {
        yield* s.grantEnvelope(envelope)
        expect(yield* Effect.flip(s.check(a))).toMatchObject({ reason: "permission request denied" })
        yield* s.check(b)
      }))
  })))

it.effect("the same scripted layer starts a new cursor on each independent build", () =>
  Effect.scoped(Effect.gen(function*() {
    const layer = Test.layerScripted(["once"])
    const check = Effect.flatMap(GrantStore, (s) => s.check(a))
    yield* check.pipe(Effect.provide(layer))
    yield* check.pipe(Effect.provide(layer))
  })))

it.effect("concurrent scripted consumers use each position only once", () =>
  Effect.scoped(Effect.gen(function*() {
    yield* scripted(["once", "deny", "run"], (s) =>
      Effect.gen(function*() {
        const outcomes = yield* Effect.forEach([a, b, a, b], (item) =>
          s.check(item).pipe(Effect.match({
            onSuccess: () => "ok",
            onFailure: (e) => "reason" in e ? e.reason : e.code
          })), { concurrency: 4 })
        expect([...outcomes].sort()).toEqual([
          "ok",
          "ok",
          "permission reply script exhausted",
          "permission request denied"
        ])
      }))
  })))

it.effect("a nested test grant provider restores the outer cursor", () =>
  Effect.scoped(Effect.gen(function*() {
    yield* scripted(["deny", "once"], (s) =>
      Effect.gen(function*() {
        yield* Effect.flatMap(GrantStore, (inner) => inner.check(a)).pipe(Effect.provide(Test.layerAllow))
        const restored = yield* GrantStore
        expect(restored).toBe(s)
        expect(yield* Effect.flip(restored.check(a))).toMatchObject({ reason: "permission request denied" })
        yield* s.check(a)
      }))
  })))

it.effect("a failed child effect restores the previous capability context before recovery", () =>
  Effect.scoped(Effect.gen(function*() {
    const before = yield* Sets.current
    const after = yield* Effect.fail("stop").pipe(Sets.attenuate([pa]), Effect.catch(() => Sets.current))
    expect(Sets.equals(before, after)).toBe(true)
  })))

it.effect("reusing one scoped computation under different parents intersects at execution", () =>
  Effect.scoped(Effect.gen(function*() {
    const inner = Sets.current.pipe(Sets.attenuate([pa, pb]))
    const left = yield* inner.pipe(Sets.attenuate([pa]))
    const right = yield* inner.pipe(Sets.attenuate([pb]))
    expect([Sets.allows(left, a), Sets.allows(left, b)]).toEqual([true, false])
    expect([Sets.allows(right, a), Sets.allows(right, b)]).toEqual([false, true])
  })))

it.effect("a finalizer registered and run inside a scoped effect observes the scoped group", () =>
  Effect.scoped(Effect.gen(function*() {
    let observed: Sets.CapabilitySet | undefined
    yield* Effect.void.pipe(
      Effect.ensuring(Effect.map(Sets.current, (value) => {
        observed = value
      })),
      Sets.attenuate([pa])
    )
    expect(observed).toEqual(Sets.fromPatterns([pa]))
  })))

it.effect("a child retains its context when the parent leaves the provider before joining", () =>
  Effect.scoped(Effect.gen(function*() {
    const gate = yield* Deferred.make<void>()
    const child = yield* Deferred.await(gate).pipe(
      Effect.andThen(Sets.current),
      Effect.forkChild({ startImmediately: true }),
      Sets.attenuate([pb])
    )
    expect(Sets.allows(yield* Sets.current, a)).toBe(true)
    yield* Deferred.succeed(gate, undefined)
    expect(yield* Fiber.join(child)).toEqual(Sets.fromPatterns([pb]))
  })))

it.effect("interrupting a scoped worker runs cleanup before the parent continues", () =>
  Effect.scoped(Effect.gen(function*() {
    const start = yield* Deferred.make<void>()
    let observed: Sets.CapabilitySet | undefined
    const child = yield* Deferred.succeed(start, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.ensuring(Effect.map(Sets.current, (value) => {
        observed = value
      })),
      Sets.attenuate([pb]),
      Effect.forkChild({ startImmediately: true })
    )
    yield* Deferred.await(start)
    yield* Fiber.interrupt(child)
    expect(observed).toEqual(Sets.fromPatterns([pb]))
    expect(Sets.allows(yield* Sets.current, a)).toBe(true)
  })))

it.effect("an ambient decision context survives a scheduler yield unchanged", () =>
  Effect.scoped(Effect.gen(function*() {
    const pair = yield* Effect.gen(function*() {
      const before = yield* Sets.current
      yield* Effect.yieldNow
      return [before, yield* Sets.current]
    }).pipe(Sets.attenuate([pa]))
    expect(pair).toEqual([Sets.fromPatterns([pa]), Sets.fromPatterns([pa])])
  })))

it.effect("a nested workspace provider restores the outer root for later consumers", () =>
  Effect.scoped(Effect.gen(function*() {
    const roots = yield* Effect.gen(function*() {
      const original = yield* Workspace.Workspace
      const nested = yield* Effect.map(Workspace.Workspace, (w) => w.root).pipe(
        Effect.provide(Workspace.layer("/work/child"))
      )
      return [original.root, nested, (yield* Workspace.Workspace).root]
    }).pipe(Effect.provide(Workspace.layer("/work")))
    expect(roots).toEqual(["/work", "/work/child", "/work"])
  })))
