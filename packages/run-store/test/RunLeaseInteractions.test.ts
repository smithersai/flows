import { expect, it } from "@effect/vitest"
import { Clock, Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { type RunSnapshot, RunStore, type Service } from "../src/RunStore.ts"
import * as TestRunStore from "../src/test/TestRunStore.ts"

const a = { hostId: "local", pid: 1, nonce: "first" }
const b = { ...a, nonce: "restart" }
const c = { ...a, hostId: "remote" }
const pending: RunSnapshot = { status: "pending", owner: null, heartbeatAtMs: null }
const live: RunSnapshot = { status: "running", owner: a, heartbeatAtMs: 10 }
const late = 50_000
const evidence = { expectedOwner: a, checkedAtMs: late, kind: "same-host-pid-dead" } as const
const remote = { ...evidence, kind: "cross-host-unreachable-stale" } as const
const check = <E>(name: string, body: (s: Service) => Effect.Effect<void, E>) =>
  it.effect(name, () =>
    Effect.gen(function*() {
      const s = yield* RunStore
      yield* s.create("r", "[1]")
      yield* body(s)
    }).pipe(Effect.provide(TestRunStore.layer), Effect.scoped))

const own = (s: Service) =>
  Effect.gen(function*() {
    expect(yield* s.claimAndOwn("r", pending, a, 10)).toEqual({ _tag: "Activated" })
  })
const reserve = (s: Service) =>
  Effect.gen(function*() {
    yield* own(s)
    expect(yield* s.steal("r", live, b, late, evidence)).toEqual({ _tag: "Claimed", claimedAtMs: late })
  })
check("claim checks the expected heartbeat even on a pending run", (s) =>
  Effect.gen(function*() {
    expect(yield* s.claim("r", { ...pending, heartbeatAtMs: 0 }, a, 0)).toEqual({ _tag: "SnapshotChanged" })
    expect((yield* s.get("r")).claim).toBeNull()
  }))

check("an occupied pending reservation blocks immediate ownership by its claimant", (s) =>
  Effect.gen(function*() {
    yield* s.claim("r", pending, a, 0)
    expect(yield* s.claimAndOwn("r", pending, a, 1)).toEqual({ _tag: "AlreadyClaimed" })
    expect(yield* s.activate("r", a, 0, pending)).toEqual({ _tag: "Activated" })
  }))

check("activation uses the clock at commit instead of the reservation time", (s) =>
  Effect.gen(function*() {
    yield* s.claim("r", pending, a, 0)
    yield* TestClock.adjust(Duration.millis(12))
    const now = yield* Clock.currentTimeMillis
    yield* s.activate("r", a, 0, pending)
    expect(yield* s.get("r")).toMatchObject({ startedAtMs: now, heartbeatAtMs: now, claim: null, claimedAtMs: null })
  }))

check("a bad activation snapshot releases its reservation for the next worker", (s) =>
  Effect.gen(function*() {
    yield* s.claim("r", pending, a, 1)
    expect(yield* s.activate("r", a, 1, { ...pending, status: "suspended" })).toEqual({ _tag: "SnapshotChanged" })
    expect(yield* s.claimAndOwn("r", pending, b, 2)).toEqual({ _tag: "Activated" })
  }))

check("the original activation cannot be replayed to reset a newer pulse", (s) =>
  Effect.gen(function*() {
    yield* s.claim("r", pending, a, 1)
    yield* s.activate("r", a, 1, pending)
    yield* s.heartbeat("r", a, 200)
    const before = yield* s.get("r")
    expect(yield* s.activate("r", a, 1, pending)).toEqual({ _tag: "ClaimLost" })
    expect(yield* s.get("r")).toEqual(before)
  }))

check("a mismatched claimant takes precedence over a mismatched activation snapshot", (s) =>
  Effect.gen(function*() {
    yield* s.claim("r", pending, a, 1)
    expect(yield* s.activate("r", b, 1, live)).toEqual({ _tag: "ClaimLost" })
    expect(yield* s.activate("r", a, 1, pending)).toEqual({ _tag: "Activated" })
  }))

check("abandoning a pending reservation permits a new two-phase claimant", (s) =>
  Effect.gen(function*() {
    yield* s.claim("r", pending, a, 1)
    yield* s.abandonClaim("r", a, 1)
    expect(yield* s.claim("r", pending, b, 2)).toEqual({ _tag: "Claimed", claimedAtMs: 2 })
    expect(yield* s.get("r")).toMatchObject({ claim: b, claimedAtMs: 2, startedAtMs: null })
  }))

check("a reservation at the epoch can be recovered across hosts", (s) =>
  Effect.gen(function*() {
    yield* s.claim("r", pending, a, 0)
    expect(yield* s.recoverClaim("r", a, 0, c, late, remote)).toEqual({ _tag: "Recovered" })
    expect(yield* s.get("r")).toMatchObject({ status: "pending", owner: null, claim: null, claimedAtMs: null })
  }))

check(
  "a stale recovery request cannot erase a replacement claim by a restarted process",
  (s) =>
    Effect.gen(function*() {
      yield* s.claim("r", pending, a, 2)
      yield* s.abandonClaim("r", a, 2)
      yield* s.claim("r", pending, b, 2)
      expect(yield* s.recoverClaim("r", a, 2, c, late, remote)).toEqual({ _tag: "ClaimChanged" })
      expect((yield* s.get("r")).claim).toEqual(b)
    })
)

check("recovering a takeover reservation preserves the previous running lease", (s) =>
  Effect.gen(function*() {
    yield* reserve(s)
    expect(yield* s.recoverClaim("r", b, late, c, 2 * late, { ...remote, expectedOwner: b, checkedAtMs: 2 * late }))
      .toEqual({ _tag: "Recovered" })
    expect(yield* s.get("r")).toMatchObject({ ...live, claim: null, claimedAtMs: null })
    expect(yield* s.heartbeat("r", a, 2 * late)).toEqual({ _tag: "Updated" })
  }))

check(
  "recoverClaim rejects evidence about the owner instead of its pending replacement",
  (s) =>
    Effect.gen(function*() {
      yield* reserve(s)
      expect(yield* s.recoverClaim("r", b, late, c, 2 * late, { ...remote, checkedAtMs: 2 * late })).toEqual({
        _tag: "LivenessUnconfirmed"
      })
      expect((yield* s.get("r")).claim).toEqual(b)
    })
)

check("a stale owner can re-admit its exact identity without evidence", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    expect(yield* s.claimAndOwn("r", live, { ...a }, late)).toEqual({ _tag: "Activated" })
    expect(yield* s.get("r")).toMatchObject({ owner: a, startedAtMs: 10, heartbeatAtMs: late })
  }))

check("a self claim cannot bypass a fresh lease", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    expect(yield* s.claimAndOwn("r", live, a, 11)).toEqual({ _tag: "HeartbeatFresh" })
    expect(yield* s.get("r")).toMatchObject(live)
  }))

check("a stale but superseded pulse defeats a takeover with valid evidence", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    yield* s.heartbeat("r", a, 11)
    expect(yield* s.claimAndOwn("r", live, b, late, evidence)).toEqual({ _tag: "SnapshotChanged" })
    expect(yield* s.get("r")).toMatchObject({ ...live, heartbeatAtMs: 11 })
  }))

check("an absent row takes precedence over missing takeover evidence", (s) =>
  Effect.gen(function*() {
    expect(yield* s.claimAndOwn("missing", live, b, late)).toEqual({ _tag: "NotFound" })
  }))

check("a competing claim takes precedence over missing takeover evidence", (s) =>
  Effect.gen(function*() {
    yield* reserve(s)
    expect(yield* s.claimAndOwn("r", live, c, late)).toEqual({ _tag: "AlreadyClaimed" })
  }))

check("a conflicting claim still wins classification after a fresh pulse", (s) =>
  Effect.gen(function*() {
    yield* reserve(s)
    yield* s.heartbeat("r", a, late)
    expect(yield* s.steal("r", live, c, late, remote)).toEqual({ _tag: "AlreadyClaimed" })
  }))

check("an old pulse leaves the takeover comparison unchanged", (s) =>
  Effect.gen(function*() {
    yield* reserve(s)
    yield* s.heartbeat("r", a, 9)
    expect(yield* s.activate("r", b, late, live)).toEqual({ _tag: "Activated" })
    expect((yield* s.get("r")).owner).toEqual(b)
  }))

check("a state-only update during a takeover is visible to the replacement", (s) =>
  Effect.gen(function*() {
    yield* reserve(s)
    yield* s.transitionOwned("r", a, "running", "false")
    expect(yield* s.activate("r", b, late, live)).toEqual({ _tag: "Activated" })
    expect(yield* s.get("r")).toMatchObject({ owner: b, stateJson: "false", startedAtMs: 10 })
  }))

check("terminal completion wins against a reserved but unactivated steal", (s) =>
  Effect.gen(function*() {
    yield* reserve(s)
    yield* s.transitionOwned("r", a, "completed", "42")
    expect(yield* s.activate("r", b, late, live)).toEqual({ _tag: "ClaimLost" })
    expect(yield* s.get("r")).toMatchObject({ claim: null, claimedAtMs: null, status: "completed", stateJson: "42" })
  }))

check("cancellation before activation survives the snapshot comparison", (s) =>
  Effect.gen(function*() {
    yield* s.claim("r", pending, a, 1)
    yield* s.requestCancel("r", 2)
    expect(yield* s.activate("r", a, 1, pending)).toEqual({ _tag: "Activated" })
    expect((yield* s.get("r")).cancelRequestedAtMs).toBe(2)
  }))

check("epoch cancellation counts as present for a guarded state write", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    yield* s.requestCancel("r", 0)
    expect(yield* s.transitionOwned("r", a, "running", "null", { cancelRequested: "present" })).toEqual({
      _tag: "Transitioned"
    })
    expect(yield* s.get("r")).toMatchObject({ ...live, stateJson: "null", cancelRequestedAtMs: 0 })
  }))

check("an earlier timestamp on a late cancellation cannot backdate the winner", (s) =>
  Effect.gen(function*() {
    yield* s.requestCancel("r", 20)
    expect(yield* s.requestCancel("r", 0)).toEqual({ _tag: "AlreadyRequested", requestedAtMs: 20 })
    expect((yield* s.get("r")).cancelRequestedAtMs).toBe(20)
  }))

check("a rejected suspension cannot erase a competing claim or replace the payload", (s) =>
  Effect.gen(function*() {
    yield* reserve(s)
    yield* s.requestCancel("r", 2)
    const before = yield* s.get("r")
    expect(yield* s.transitionOwned("r", a, "suspended", "[]", { cancelRequested: "absent" })).toEqual({
      _tag: "GuardFailed"
    })
    expect(yield* s.get("r")).toEqual(before)
  }))

check("a rejected running update leaves the durable checkpoint intact", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    expect(yield* s.transitionOwned("r", a, "running", "[]", { cancelRequested: "present" })).toEqual({
      _tag: "GuardFailed"
    })
    expect(yield* s.get("r")).toMatchObject({ ...live, stateJson: "[1]" })
  }))

check("a failed guard cannot conceal a lost fence on a state-only update", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    expect(yield* s.transitionOwned("r", c, "running", "42", { cancelRequested: "present" })).toEqual({
      _tag: "FenceLost"
    })
    expect((yield* s.get("r")).stateJson).toBe("[1]")
  }))

check(
  "cancellation requested after completion records intent without reopening the run",
  (s) =>
    Effect.gen(function*() {
      yield* own(s)
      yield* s.transitionOwned("r", a, "completed")
      const before = yield* s.get("r")
      yield* s.requestCancel("r", 2)
      expect(yield* s.get("r")).toEqual({ ...before, cancelRequestedAtMs: 2 })
    })
)

check("a replacement owner inherits the cancellation guard", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    yield* s.requestCancel("r", 20)
    yield* s.claimAndOwn("r", live, c, late, remote)
    expect(yield* s.transitionOwned("r", c, "completed", undefined, { cancelRequested: "absent" })).toEqual({
      _tag: "GuardFailed"
    })
    expect(yield* s.get("r")).toMatchObject({ owner: c, cancelRequestedAtMs: 20 })
  }))

check(
  "suspension and immediate resume preserve the initial start time and current state",
  (s) =>
    Effect.gen(function*() {
      yield* own(s)
      yield* s.transitionOwned("r", a, "suspended", "[2]")
      const paused = yield* s.get("r")
      expect(yield* s.claimAndOwn("r", paused, b, 40)).toEqual({ _tag: "Activated" })
      expect(yield* s.get("r")).toMatchObject({
        startedAtMs: 10,
        heartbeatAtMs: 40,
        finishedAtMs: null,
        stateJson: "[2]",
        owner: b
      })
    })
)

check("a two-phase resume preserves a zero start and the previous cancel marker", (s) =>
  Effect.gen(function*() {
    yield* s.claimAndOwn("r", pending, a, 0)
    yield* s.requestCancel("r", 1)
    yield* s.transitionOwned("r", a, "suspended")
    const paused = yield* s.get("r")
    yield* s.claim("r", paused, b, 3)
    yield* TestClock.adjust(Duration.millis(20))
    expect(yield* s.activate("r", b, 3, paused)).toEqual({ _tag: "Activated" })
    expect(yield* s.get("r")).toMatchObject({ startedAtMs: 0, owner: b, cancelRequestedAtMs: 1 })
  }))

check("requeueing to pending leaves the run reclaimable without a finish time", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    yield* s.transitionOwned("r", a, "pending", "2")
    expect(yield* s.get("r")).toMatchObject({ ...pending, startedAtMs: 10, finishedAtMs: null, stateJson: "2" })
    expect(yield* s.claim("r", pending, b, 21)).toEqual({ _tag: "Claimed", claimedAtMs: 21 })
  }))

check("a stale pending snapshot cannot claim a suspended run with the same null lease", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    yield* s.transitionOwned("r", a, "suspended")
    expect(yield* s.claim("r", pending, a, 20)).toEqual({ _tag: "SnapshotChanged" })
    expect((yield* s.get("r")).claim).toBeNull()
  }))

check(
  "a terminal transition takes its time from the clock and preserves the last state",
  (s) =>
    Effect.gen(function*() {
      yield* own(s)
      yield* s.transitionOwned("r", a, "running", "0")
      yield* TestClock.adjust(Duration.millis(25))
      const now = yield* Clock.currentTimeMillis
      yield* s.transitionOwned("r", a, "failed")
      expect(yield* s.get("r")).toMatchObject({ startedAtMs: 10, finishedAtMs: now, stateJson: "0" })
    })
)

check("duplicate terminal delivery cannot rewrite a final state or finish time", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    yield* s.transitionOwned("r", a, "cancelled", "null")
    const before = yield* s.get("r")
    yield* TestClock.adjust(Duration.millis(5))
    expect(yield* s.transitionOwned("r", a, "completed", "true")).toEqual({ _tag: "FenceLost" })
    expect(yield* s.get("r")).toEqual(before)
  }))

check("invalid state is rejected before checking a cancellation guard", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    expect(yield* Effect.flip(s.transitionOwned("r", a, "failed", "bad", { cancelRequested: "present" })))
      .toMatchObject({ code: "invalid_run", method: "transitionOwned" })
    expect(yield* s.get("r")).toMatchObject(live)
  }))

check("a missing parent leaves the child id available for retry", (s) =>
  Effect.gen(function*() {
    expect(yield* Effect.flip(s.create("child", "{}", { parentRunId: "later" }))).toMatchObject({
      code: "constraint",
      method: "create"
    })
    yield* s.create("later", "{}")
    yield* s.create("child", "{}", { parentRunId: "later" })
    expect((yield* s.get("child")).parentRunId).toBe("later")
  }))

check("a duplicate round fails atomically and permits retry in another lineage", (s) =>
  Effect.gen(function*() {
    yield* s.create("child", "{}", { lineageId: "one", roundOrdinal: 0 })
    expect(yield* Effect.flip(s.create("second", "42", { lineageId: "one", roundOrdinal: 0 }))).toMatchObject({
      code: "constraint"
    })
    yield* s.create("second", "false", { lineageId: "two", roundOrdinal: 0 })
    expect(yield* s.get("second")).toMatchObject({ lineageId: "two", roundOrdinal: 0, stateJson: "false" })
  }))

check("separate rounds of the same lineage do not share cancellation", (s) =>
  Effect.gen(function*() {
    yield* s.create("x", "{}", { lineageId: "r", roundOrdinal: 0 })
    yield* s.create("y", "{}", { lineageId: "r", roundOrdinal: 1, parentRunId: "x" })
    yield* s.requestCancel("x", 5)
    expect((yield* s.get("y")).cancelRequestedAtMs).toBeNull()
    expect((yield* s.get("r")).cancelRequestedAtMs).toBeNull()
  }))

check("lineage and immediate parent remain separate through finalization", (s) =>
  Effect.gen(function*() {
    yield* s.create("x", "{}", { parentRunId: "r" })
    yield* s.create("y", "{}", { lineageId: "r", roundOrdinal: 2, parentRunId: "x" })
    yield* s.claimAndOwn("y", pending, a, 10)
    yield* s.transitionOwned("y", a, "completed", "42")
    expect(yield* s.get("y")).toMatchObject({
      status: "completed",
      lineageId: "r",
      roundOrdinal: 2,
      parentRunId: "x",
      stateJson: "42"
    })
  }))

check("a conflicting create cannot overwrite a running lease or attach ancestry", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    yield* s.create("other", "{}")
    const before = yield* s.get("r")
    expect(yield* Effect.flip(s.create("r", "false", { parentRunId: "other" }))).toMatchObject({ code: "constraint" })
    expect(yield* s.get("r")).toEqual(before)
  }))

check("a changed running snapshot needs a refresh before more evidence", (s) =>
  Effect.gen(function*() {
    yield* own(s)
    expect(yield* s.claimAndOwn("r", live, b, late)).toEqual({ _tag: "EvidenceRequired" })
    for (const snapshot of [
      { ...live, heartbeatAtMs: 9 },
      { ...live, owner: { ...a, nonce: "older" } },
      { ...live, owner: { ...a, hostId: "other" } },
      { ...live, owner: { ...a, pid: 2 } }
    ]) {
      expect(yield* s.claimAndOwn("r", snapshot, b, late)).toEqual({ _tag: "SnapshotChanged" })
    }
    expect(yield* s.get("r")).toMatchObject(live)
  }))

for (const status of ["suspended", "completed"] as const) {
  check("a changed running snapshot reports a transition to " + status, (s) =>
    Effect.gen(function*() {
      yield* own(s)
      yield* s.transitionOwned("r", a, status)
      expect(yield* s.claimAndOwn("r", live, b, late)).toEqual({ _tag: "SnapshotChanged" })
      expect(yield* s.get("r")).toMatchObject({ status, owner: null })
    }))
}
