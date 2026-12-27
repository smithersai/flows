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
const parallel = { concurrency: "unbounded" } as const
const read = (s: AttemptStore.Service) => s.get(id).pipe(Effect.map((v) => Option.getOrThrow(v)))
const check = <E>(name: string, body: (r: RunStore.Service, s: AttemptStore.Service) => Effect.Effect<void, E>) =>
  it.effect(name, () =>
    Effect.gen(function*() {
      const r = yield* RunStore.RunStore
      yield* r.create("r", "{}")
      yield* body(r, yield* AttemptStore.AttemptStore)
    }).pipe(Effect.provide(TestRunStore.layer), Effect.scoped))
check("racing cancellation requests agree on the first stored time", (r) =>
  Effect.gen(function*() {
    const results = yield* Effect.forEach([3, 0, 9], (t) => r.requestCancel("r", t), parallel)
    const winner = results.findIndex((x) => x._tag === "CancelRequested")
    expect(winner).toBeGreaterThanOrEqual(0)
    const requestedAtMs = [3, 0, 9][winner]
    expect(results).toEqual(
      results.map((_, index) => ({ _tag: index === winner ? "CancelRequested" : "AlreadyRequested", requestedAtMs }))
    )
    expect((yield* r.get("r")).cancelRequestedAtMs).toBe(requestedAtMs)
  }))

check("a cancel request racing guarded completion never vanishes", (r) =>
  Effect.gen(function*() {
    yield* own(r)
    const [finish, cancel] = yield* Effect.all([
      r.transitionOwned("r", a, "completed", "1", { cancelRequested: "absent" }),
      r.requestCancel("r", 3)
    ], parallel)
    expect(cancel).toEqual({ _tag: "CancelRequested", requestedAtMs: 3 })
    const current = yield* r.get("r")
    expect(current.cancelRequestedAtMs).toBe(3)
    expect([["GuardFailed", "running", "{}"], ["Transitioned", "completed", "1"]]).toContainEqual([
      finish._tag,
      current.status,
      current.stateJson
    ])
  }))

check("two different run endings persist exactly the winning status and payload", (r) =>
  Effect.gen(function*() {
    yield* own(r)
    const [x, y] = yield* Effect.all([
      r.transitionOwned("r", a, "failed", "1"),
      r.transitionOwned("r", a, "completed", "2")
    ], parallel)
    expect([x._tag, y._tag].sort()).toEqual(["FenceLost", "Transitioned"])
    expect(yield* r.get("r")).toMatchObject(
      x._tag === "Transitioned" ? { status: "failed", stateJson: "1" } : { status: "completed", stateJson: "2" }
    )
  }))

check("competing creations cannot mix ancestry and payload", (r) =>
  Effect.gen(function*() {
    const create = (parentRunId: string) =>
      r.create("child", JSON.stringify(parentRunId), { parentRunId }).pipe(
        Effect.match({ onSuccess: () => "created", onFailure: (e) => e.code })
      )
    yield* r.create("second", "{}")
    const results = yield* Effect.all([create("r"), create("second")], parallel)
    expect([...results].sort()).toEqual(["constraint", "created"])
    const parentRunId = results[0] === "created" ? "r" : "second"
    expect(yield* r.get("child")).toMatchObject({ parentRunId, stateJson: JSON.stringify(parentRunId) })
  }))

check("two run ids competing for one lineage slot leave no orphan run", (r) =>
  Effect.gen(function*() {
    const create = (key: string) =>
      r.create(key, "{}", { lineageId: "r", roundOrdinal: 1 }).pipe(
        Effect.match({ onSuccess: () => "created", onFailure: (e) => e.code })
      )
    const results = yield* Effect.all([create("x"), create("y")], parallel)
    expect([...results].sort()).toEqual(["constraint", "created"])
    expect((yield* Effect.flip(r.get(results[0] === "created" ? "y" : "x"))).code).toBe("not_found_row")
  }))

check("a two-phase claim and immediate admission are mutually exclusive", (r) =>
  Effect.gen(function*() {
    const [x, y] = yield* Effect.all([r.claim("r", pending, a, 1), r.claimAndOwn("r", pending, b, 1)], parallel)
    const current = yield* r.get("r")
    expect([["Claimed", "AlreadyClaimed", a, null], ["HeartbeatFresh", "Activated", null, b]]).toContainEqual([
      x._tag,
      y._tag,
      current.claim,
      current.owner
    ])
  }))

check("activation and abandonment cannot both consume a reservation", (r) =>
  Effect.gen(function*() {
    yield* r.claim("r", pending, a, 1)
    const [x, y] = yield* Effect.all([r.activate("r", a, 1, pending), r.abandonClaim("r", a, 1)], parallel)
    const current = yield* r.get("r")
    expect(current.claim).toBeNull()
    expect([["Activated", "ClaimLost", a], ["ClaimLost", "Abandoned", null]]).toContainEqual([
      x._tag,
      y._tag,
      current.owner
    ])
  }))

check("only one observer recovers a stale claimant", (r) =>
  Effect.gen(function*() {
    yield* r.claim("r", pending, a, 1)
    const results = yield* Effect.forEach([b, c], (observer) =>
      r.recoverClaim("r", a, 1, observer, 50000, evidence), parallel)
    expect(
      results.map((x) =>
        x._tag
      ).sort()
    ).toEqual(["ClaimChanged", "Recovered"])
    expect(yield* r.get("r")).toMatchObject({ ...pending, claim: null, claimedAtMs: null })
  }))

check("concurrent steal reservations identify exactly one claimant", (r) =>
  Effect.gen(function*() {
    yield* own(r)
    const results = yield* Effect.forEach([b, c], (worker) => r.steal("r", stale, worker, 50000, evidence), parallel)
    expect(results.map((x) => x._tag).sort()).toEqual(["AlreadyClaimed", "Claimed"])
    expect(yield* r.get("r")).toMatchObject({
      ...stale,
      claim: results[0]?._tag === "Claimed" ? b : c,
      claimedAtMs: 50000
    })
  }))

check("a live pulse and an immediate takeover cannot both succeed", (r) =>
  Effect.gen(function*() {
    yield* own(r)
    const [pulse, take] = yield* Effect.all(
      [r.heartbeat("r", a, 50001), r.claimAndOwn("r", stale, b, 50000, evidence)],
      parallel
    )
    const current = yield* r.get("r")
    expect([["Updated", "HeartbeatFresh", a, 50001], ["FenceLost", "Activated", b, 50000]]).toContainEqual([
      pulse._tag,
      take._tag,
      current.owner,
      current.heartbeatAtMs
    ])
  }))

check("concurrent identical puts establish one insert and replay the winner", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    const results = yield* Effect.forEach([1, 2, 3], () => s.put(row, a), parallel)
    expect(results.map((x) => x._tag).sort()).toEqual(["ExistingSame", "ExistingSame", "Inserted"])
    expect(yield* read(s)).toEqual(row)
  }))

check("divergent puts preserve a whole winning attempt", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    const candidates = [{ ...row, meta: 1, checkpoint: 1 }, { ...row, meta: 2, checkpoint: 2 }]
    const results = yield* Effect.forEach(candidates, (item) => s.put(item, a), parallel)
    expect(results.map((x) => x._tag).sort()).toEqual(["Conflict", "Inserted"])
    expect(yield* read(s)).toEqual(candidates[results.findIndex((x) => x._tag === "Inserted")])
  }))

check("concurrent retry ordinals remain independently readable", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    const candidates = [0, 1, 2].map((attempt) => ({ ...row, attempt, checkpoint: attempt }))
    const results = yield* Effect.forEach(candidates, (item) => s.put(item, a), parallel)
    expect(results.map((x) => x._tag)).toEqual(["Inserted", "Inserted", "Inserted"])
    for (const item of candidates) expect(Option.getOrThrow(yield* s.get(item))).toEqual(item)
  }))

check("disjoint patches compose without a lost update", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    const results = yield* Effect.all([
      s.patch(id, { meta: 1 }, a),
      s.patch(id, { error: 2 }, a),
      s.patch(id, { outcome: 3 }, a)
    ], parallel)
    expect(results.map((x) => x._tag)).toEqual(["Patched", "Patched", "Patched"])
    expect(yield* read(s)).toEqual({ ...row, meta: 1, error: 2, outcome: 3 })
  }))

check("overlapping patches cannot tear related evidence fields", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    const writes = [{ meta: 1, checkpoint: 1 }, { meta: 2, checkpoint: 2 }]
    const results = yield* Effect.forEach(writes, (fields) => s.patch(id, fields, a), parallel)
    expect(results.map((x) => x._tag)).toEqual(["Patched", "Patched"])
    expect(writes.map((fields) => ({ ...row, ...fields }))).toContainEqual(yield* read(s))
  }))

check("a liveness-only pulse racing a checkpoint patch preserves both", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    const [pulse, patch] = yield* Effect.all(
      [s.heartbeat("r", "step", 0, a, 2), s.patch(id, { checkpoint: false }, a)],
      parallel
    )
    expect([pulse._tag, patch._tag]).toEqual(["Updated", "Patched"])
    expect(yield* read(s)).toEqual({ ...row, heartbeatAtMs: 2, checkpoint: false })
  }))

check("simultaneous checkpoint pulses keep a matching time and payload", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    const results = yield* Effect.forEach([10, 20], (t) => s.heartbeat("r", "step", 0, a, t, { t }), parallel)
    expect(results.map((x) => x._tag)).toEqual(["Updated", "Updated"])
    expect([10, 20].map((t) => ({ ...row, heartbeatAtMs: t, checkpoint: { t } }))).toContainEqual(yield* read(s))
  }))

check("only one terminal attempt transition can set final evidence", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    const finishes = [{ ...end, outcome: 1, meta: 1 }, { ...end, state: "failed", error: 2, meta: 2, finishedAtMs: 31 }]
    const results = yield* Effect.forEach(finishes, (input) => s.finish(input, a), parallel)
    expect(results.map((x) => x._tag).sort()).toEqual(["Finished", "StateChanged"])
    expect(yield* read(s)).toEqual({ ...row, ...finishes[results.findIndex((x) => x._tag === "Finished")] })
  }))

check("a checkpoint racing finish is either fully recorded or refused", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    const [pulse, finish] = yield* Effect.all([s.heartbeat("r", "step", 0, a, 20, 1), s.finish(end, a)], parallel)
    expect(finish._tag).toBe("Finished")
    expect(["Updated", "StateChanged"]).toContain(pulse._tag)
    expect(yield* read(s)).toStrictEqual({
      ...row,
      ...end,
      ...(pulse._tag === "Updated" ? { checkpoint: 1, heartbeatAtMs: 20 } : {})
    })
  }))

check("a late evidence patch composes with a simultaneous terminal outcome", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    const [patch, finish] = yield* Effect.all(
      [s.patch(id, { error: 1 }, a), s.finish({ ...end, outcome: 2 }, a)],
      parallel
    )
    expect([patch._tag, finish._tag]).toEqual(["Patched", "Finished"])
    expect(yield* read(s)).toEqual({ ...row, ...end, error: 1, outcome: 2 })
  }))
