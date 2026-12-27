import { expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { AttemptStore, RunStore } from "../src/index.ts"
import * as TestRunStore from "../src/test/TestRunStore.ts"

const a = { hostId: "host", pid: 1, nonce: "a" }
const b = { ...a, nonce: "b" }
const c = { ...a, nonce: "c" }
const pending = { status: "pending", owner: null, heartbeatAtMs: null } as const
const stale = { status: "running", owner: a, heartbeatAtMs: 1 } as const
const evidence = { kind: "same-host-pid-dead", expectedOwner: a, checkedAtMs: 50000 } as const
const id = { runId: "r", stepKeyDigest: "step", attempt: 0 }
const row = { ...id, state: "running", startedAtMs: 1, meta: 0 }
const end = { ...id, state: "done", finishedAtMs: 30 }
const own = (r: RunStore.Service) => r.claimAndOwn("r", pending, a, 1)

const read = (s: AttemptStore.Service) => s.get(id).pipe(Effect.map((v) => Option.getOrThrow(v)))
const check = <E>(name: string, body: (r: RunStore.Service, s: AttemptStore.Service) => Effect.Effect<void, E>) =>
  it.effect(name, () =>
    Effect.gen(function*() {
      const r = yield* RunStore.RunStore
      yield* r.create("r", "{}")
      yield* body(r, yield* AttemptStore.AttemptStore)
    }).pipe(Effect.provide(TestRunStore.layer), Effect.scoped))
check("resume from the last checkpoint after the owner suspends mid-step", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    yield* s.heartbeat("r", "step", 0, a, 7, { page: 2 })
    yield* r.transitionOwned("r", a, "suspended", "{\"cursor\":\"step\"}")
    expect(yield* s.heartbeat("r", "step", 0, a, 9, { page: 3 })).toEqual({ _tag: "FenceLost" })
    const snapshot = yield* r.get("r")
    expect(snapshot.stateJson).toBe("{\"cursor\":\"step\"}")
    expect(yield* r.claim("r", snapshot, b, 10)).toEqual({ _tag: "Claimed", claimedAtMs: 10 })
    expect(yield* r.activate("r", b, 10, snapshot)).toEqual({ _tag: "Activated" })
    expect((yield* read(s)).checkpoint).toEqual({ page: 2 })
    yield* s.finish({ ...end, outcome: { pages: 3 } }, b)
    yield* r.transitionOwned("r", b, "completed", JSON.stringify((yield* read(s)).outcome))
    expect(yield* r.get("r")).toMatchObject({ status: "completed", owner: null, stateJson: "{\"pages\":3}" })
    expect(yield* read(s)).toEqual({ ...row, ...end, heartbeatAtMs: 7, checkpoint: { page: 2 }, outcome: { pages: 3 } })
  }))

check(
  "a stale claimant is recovered before a second worker takes over unfinished work",
  (r, s) =>
    Effect.gen(function*() {
      yield* own(r)
      yield* s.put(row, a)
      yield* r.steal("r", stale, b, 50000, evidence)
      expect(yield* s.patch(id, { meta: 1 }, b)).toEqual({ _tag: "FenceLost" })
      expect(yield* r.recoverClaim("r", b, 50000, c, 100000, { ...evidence, expectedOwner: b, checkedAtMs: 100000 }))
        .toEqual({ _tag: "Recovered" })
      expect(yield* r.claimAndOwn("r", stale, c, 100000, { ...evidence, checkedAtMs: 100000 })).toEqual({
        _tag: "Activated"
      })
      expect(yield* r.activate("r", b, 50000, stale)).toEqual({ _tag: "ClaimLost" })
      expect(yield* s.finish(end, a)).toEqual({ _tag: "FenceLost" })
      expect(yield* s.finish({ ...end, meta: 2 }, c)).toEqual({ _tag: "Finished" })
      yield* r.transitionOwned("r", c, "completed")
      expect(yield* read(s)).toEqual({ ...row, ...end, meta: 2 })
      expect((yield* r.get("r")).status).toBe("completed")
    })
)

check("a cancellation during settlement diverts guarded success to cleanup", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    yield* r.requestCancel("r", 20)
    yield* s.finish({ ...end, outcome: "saved" }, a)
    expect(yield* r.transitionOwned("r", a, "completed", "1", { cancelRequested: "absent" })).toEqual({
      _tag: "GuardFailed"
    })
    yield* s.patch(id, { meta: { released: true } }, a)
    expect(yield* r.transitionOwned("r", a, "cancelled", "2", { cancelRequested: "present" })).toEqual({
      _tag: "Transitioned"
    })
    expect(yield* s.patch(id, { meta: 0 }, a)).toEqual({ _tag: "FenceLost" })
    expect(yield* read(s)).toMatchObject({ meta: { released: true }, outcome: "saved" })
    expect(yield* r.get("r")).toMatchObject({ status: "cancelled", stateJson: "2", cancelRequestedAtMs: 20 })
  }))

check("a retry in a later round cannot change its parent's successful attempt", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    yield* s.finish({ ...end, outcome: "first" }, a)
    yield* r.transitionOwned("r", a, "completed")
    yield* r.create("child", "{}", { parentRunId: "r", lineageId: "r", roundOrdinal: 1 })
    yield* r.claimAndOwn("child", pending, b, 100)
    const child = { ...row, runId: "child", startedAtMs: 101 }
    yield* s.put(child, b)
    yield* s.finish({ ...end, runId: "child", state: "failed", finishedAtMs: 102, error: "retry" }, b)
    const retry = { ...child, attempt: 1, startedAtMs: 103 }
    yield* s.put(retry, b)
    yield* s.finish({ ...end, runId: "child", attempt: 1, finishedAtMs: 104, outcome: "second" }, b)
    yield* r.transitionOwned("child", b, "completed")
    expect((yield* read(s)).outcome).toBe("first")
    expect(Option.getOrThrow(yield* s.get(child))).toMatchObject({ state: "failed", error: "retry" })
    expect(Option.getOrThrow(yield* s.get(retry))).toMatchObject({ state: "done", outcome: "second" })
    expect(yield* r.get("child")).toMatchObject({ status: "completed", parentRunId: "r", roundOrdinal: 1 })
  }))

check(
  "a stale snapshot invalidates takeover while the old worker continues checkpointing",
  (r, s) =>
    Effect.gen(function*() {
      yield* own(r)
      yield* s.put(row, a)
      yield* r.steal("r", stale, b, 50000, evidence)
      yield* s.heartbeat("r", "step", 0, a, 50001, 1)
      yield* r.heartbeat("r", a, 50001)
      expect(yield* r.activate("r", b, 50000, stale)).toEqual({ _tag: "SnapshotChanged" })
      expect(yield* s.heartbeat("r", "step", 0, b, 50002, 2)).toEqual({ _tag: "FenceLost" })
      yield* s.finish({ ...end, finishedAtMs: 50003 }, a)
      yield* r.transitionOwned("r", a, "completed")
      expect(yield* read(s)).toMatchObject({ state: "done", checkpoint: 1, heartbeatAtMs: 50001 })
      expect(yield* r.get("r")).toMatchObject({ status: "completed", claim: null })
    })
)
