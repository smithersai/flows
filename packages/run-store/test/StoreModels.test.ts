import { expect, it } from "@effect/vitest"
import { Duration, Effect, Option } from "effect"
import { FastCheck as fc } from "effect/testing"
import { AttemptStore, RunStore } from "../src/index.ts"
import { heartbeatStaleAfter } from "../src/Ownership.ts"
import * as TestRunStore from "../src/test/TestRunStore.ts"

const a = { hostId: "host", pid: 1, nonce: "a" }
const b = { ...a, nonce: "b" }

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
check("every cancellation guard and status combination obeys the same atomic predicate", (r) =>
  Effect.gen(function*() {
    for (const status of ["pending", "suspended", "running", "cancelled", "failed", "completed"] as const) {
      for (const cancel of [true, false]) {
        for (const guard of ["present", "absent", undefined] as const) {
          const key = JSON.stringify([status, cancel, guard])
          yield* r.create(key, "[]")
          yield* r.claimAndOwn(key, pending, a, 2)
          if (cancel) yield* r.requestCancel(key, 0)
          const before = yield* r.get(key)
          const allowed = guard === undefined || (guard === "present") === cancel
          const result = yield* r.transitionOwned(key, a, status, "42", { cancelRequested: guard })
          expect(result._tag).toBe(allowed ? "Transitioned" : "GuardFailed")
          const after = yield* r.get(key)
          if (!allowed) expect(after).toEqual(before)
          else {
            expect(after).toMatchObject({
              ...before,
              status,
              stateJson: "42",
              owner: status === "running" ? a : null,
              heartbeatAtMs: status === "running" ? 2 : null,
              finishedAtMs: after.finishedAtMs
            })
            expect(after.finishedAtMs !== null).toBe(["completed", "failed", "cancelled"].includes(status))
          }
        }
      }
    }
  }))

check(
  "all owner tuple substitutions are fenced consistently across run and attempt writes",
  (r, s) =>
    Effect.gen(function*() {
      yield* own(r)
      yield* s.put(row, a)
      for (let mask = 7; mask >= 0; mask--) {
        const worker = {
          hostId: mask & 1 ? "second" : a.hostId,
          pid: mask & 2 ? 2 : a.pid,
          nonce: mask & 4 ? "other" : a.nonce
        }
        const before = yield* r.get("r")
        const heartbeat = yield* r.heartbeat("r", worker, 20)
        const patch = yield* s.patch(id, { meta: 1 }, worker)
        const finish = yield* s.finish(end, worker)
        const transition = yield* r.transitionOwned("r", worker, "completed")
        expect([heartbeat._tag, patch._tag, finish._tag, transition._tag]).toEqual(
          mask === 0 ? ["Updated", "Patched", "Finished", "Transitioned"] : Array(4).fill("FenceLost")
        )
        if (mask !== 0) {
          expect(yield* r.get("r")).toEqual(before)
          expect(yield* read(s)).toEqual(row)
        }
      }
    })
)

check("all patch field subsets replace only supplied JSON values", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    for (let mask = 0; mask < 16; mask++) {
      const original = { ...row, attempt: mask, outcome: 1, checkpoint: 2, error: 3 }
      const patch = {
        ...(mask & 1 ? { outcome: false } : {}),
        ...(mask & 2 ? { checkpoint: null } : {}),
        ...(mask & 4 ? { error: "" } : {}),
        ...(mask & 8 ? { meta: [1] } : {})
      }
      yield* s.put(original, a)
      yield* s.patch(original, patch, a)
      expect(Option.getOrThrow(yield* s.get(original))).toStrictEqual({ ...original, ...patch })
    }
  }))

check(
  "every ordering of pulse, patch, and finish yields a serializable attempt history",
  (r, s) =>
    Effect.gen(function*() {
      yield* own(r)
      const commands = ["pulse", "finish", "patch"] as const
      let attempt = 0
      for (const first of commands) {
        for (const second of commands) {
          for (const third of commands) {
            const order = [first, second, third]
            if (new Set(order).size !== 3) continue
            const key = { ...id, attempt: attempt++ }
            yield* s.put({ ...row, ...key }, a)
            const pulseWins = order.indexOf("pulse") < order.indexOf("finish")
            for (const command of order) {
              if (command === "pulse") {
                expect((yield* s.heartbeat("r", "step", key.attempt, a, 20, 1))._tag).toBe(
                  pulseWins ? "Updated" : "StateChanged"
                )
              }
              if (command === "patch") expect((yield* s.patch(key, { meta: 2 }, a))._tag).toBe("Patched")
              if (command === "finish") expect((yield* s.finish({ ...end, ...key }, a))._tag).toBe("Finished")
            }
            expect(Option.getOrThrow(yield* s.get(key))).toStrictEqual({
              ...row,
              ...end,
              ...key,
              meta: 2,
              ...(pulseWins ? { heartbeatAtMs: 20, checkpoint: 1 } : {})
            })
          }
        }
      }
      expect(attempt).toBe(6)
    })
)

check("seeded out-of-order pulse streams agree with a prefix maximum model", (r) =>
  Effect.gen(function*() {
    yield* own(r)
    let maximum = 1
    for (const t of fc.sample(fc.integer({ min: 0, max: 50000 }), { seed: 413, numRuns: 48 })) {
      maximum = Math.max(t, maximum)
      expect((yield* r.heartbeat("r", a, t))._tag).toBe("Updated")
      expect((yield* r.get("r")).heartbeatAtMs).toBe(maximum)
    }
  }))

check("seeded mixed payload patches agree with a last-write-per-field model", (r, s) =>
  Effect.gen(function*() {
    yield* own(r)
    yield* s.put(row, a)
    let model: AttemptStore.Attempt = row
    const field = fc.constantFrom("checkpoint", "error", "meta", "outcome")
    const value = fc.oneof(
      fc.string(),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.array(fc.integer(), { maxLength: 3 })
    )
    for (const [key, v] of fc.sample(fc.tuple(field, value), { seed: 147, numRuns: 48 })) {
      const patch: AttemptStore.AttemptPatch = { [key]: v }
      yield* s.patch(id, patch, a)
      model = { ...model, ...patch }
      expect(yield* read(s)).toStrictEqual(model)
    }
  }))

check("seeded admission snapshots require a matching pulse and strictly stale lease", (r) =>
  Effect.gen(function*() {
    let index = 0
    for (
      const [start, offset, exact] of fc.sample(
        fc.tuple(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: -2, max: 2 }), fc.boolean()),
        { seed: 81, numRuns: 36 }
      )
    ) {
      const key = "run-" + index++
      const now = start + Duration.toMillis(heartbeatStaleAfter) + offset
      yield* r.create(key, "{}")
      yield* r.claimAndOwn(key, pending, a, start)
      const snapshot = { ...stale, heartbeatAtMs: start + (exact ? 0 : 1) }
      const result = yield* r.claimAndOwn(key, snapshot, b, now, { ...evidence, checkedAtMs: now })
      expect(result._tag).toBe(offset <= 0 ? "HeartbeatFresh" : exact ? "Activated" : "SnapshotChanged")
      const wins = offset > 0 && exact
      expect(yield* r.get(key)).toMatchObject({
        owner: wins ? b : a,
        heartbeatAtMs: wins ? now : start,
        startedAtMs: start
      })
    }
  }))
