import { expect, it } from "@effect/vitest"
import type { DurableWriter } from "@smthrs/database/DurableWriter"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Effect, Layer, Option } from "effect"
import type * as SqlClient from "effect/unstable/sql/SqlClient"
import * as Attempts from "../src/AttemptStore.ts"
import * as Migrations from "../src/Migrations.ts"
import * as Runs from "../src/RunStore.ts"

const layer = Layer.provideMerge(Runs.layer, Layer.provideMerge(Migrations.layer, TestDatabase.layer))
const owner = { hostId: "host", pid: 3, nonce: "a" }
const other = { ...owner, nonce: "b" }
const pending = { status: "pending", owner: null, heartbeatAtMs: null } as const
const id = { runId: "r", stepKeyDigest: "step", attempt: 0 }
const row = { ...id, state: "running", startedAtMs: 1, meta: { v: 1 } }
const end = { ...id, state: "done", finishedAtMs: 30 }
const rich = { ...row, heartbeatAtMs: 10, checkpoint: 1, outcome: 2, error: 3 }
const read = (s: Attempts.Service, key: Attempts.AttemptId = id) =>
  s.get(key).pipe(Effect.map((value) => Option.getOrThrow(value)))
const pulse = (s: Attempts.Service, checkpoint?: unknown) => s.heartbeat("r", "step", 0, owner, 20, checkpoint)
const check = <E>(
  name: string,
  body: (s: Attempts.Service) => Effect.Effect<void, E, Runs.RunStore | DurableWriter | SqlClient.SqlClient>
) =>
  it.effect(name, () =>
    Effect.gen(function*() {
      const runs = yield* Runs.RunStore
      yield* runs.create("r", "{}")
      yield* runs.claimAndOwn("r", pending, owner, 1)
      yield* body(yield* Attempts.make)
    }).pipe(Effect.provide(layer), Effect.scoped))
check("a missing optional value and a persisted JSON null are different retries", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    expect(yield* s.put({ ...row, error: null }, owner)).toEqual({ _tag: "Conflict" })
    expect(yield* read(s)).not.toHaveProperty("error")
  }))

check("identical terminal replay is recognized after a separate finish", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    yield* s.finish(end, owner)
    expect(yield* s.put({ ...rich, ...end }, owner)).toEqual({ _tag: "ExistingSame" })
  }))

check("an outdated insert cannot roll back a heartbeat", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    yield* pulse(s)
    expect(yield* s.put(row, owner)).toEqual({ _tag: "Conflict" })
    expect((yield* read(s)).heartbeatAtMs).toBe(20)
  }))

check("a corrected start time requires upsert even with the same payload", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    expect(yield* s.put({ ...row, startedAtMs: 0 }, owner)).toEqual({ _tag: "Conflict" })
    expect(yield* read(s)).toEqual(row)
  }))

check("checkpoint updates change the insert replay baseline", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    yield* s.patch(id, { checkpoint: 4 }, owner)
    expect(yield* s.put(rich, owner)).toEqual({ _tag: "Conflict" })
    expect(yield* s.put({ ...rich, checkpoint: 4 }, owner)).toEqual({ _tag: "ExistingSame" })
  }))

check("a matching row does not mask a stale insert fence", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    expect(yield* s.put(row, other)).toEqual({ _tag: "FenceLost" })
  }))

check("a cancelled intent alone does not fence new work", (s) =>
  Effect.gen(function*() {
    const runs = yield* Runs.RunStore
    yield* runs.requestCancel("r", 2)
    expect(yield* s.put(row, owner)).toEqual({ _tag: "Inserted" })
    expect((yield* runs.get("r")).cancelRequestedAtMs).toBe(2)
  }))

check("a pending run is distinct from a missing parent when inserting", (s) =>
  Effect.gen(function*() {
    const runs = yield* Runs.RunStore
    yield* runs.create("pending", "{}")
    const copy = { ...row, runId: "pending" }
    expect(yield* s.put(copy, owner)).toEqual({ _tag: "FenceLost" })
    expect(Option.isNone(yield* s.get(copy))).toBe(true)
  }))

check("the largest safe ordinal remains independently addressable", (s) =>
  Effect.gen(function*() {
    const last = { ...row, attempt: Number.MAX_SAFE_INTEGER }
    yield* s.put(last, owner)
    expect(yield* read(s, last)).toEqual(last)
    expect(Option.isNone(yield* s.get({ ...id, attempt: last.attempt - 1 }))).toBe(true)
  }))

check("step names differing only in case remain distinct during settlement", (s) =>
  Effect.gen(function*() {
    const copy = { ...row, stepKeyDigest: "Step" }
    yield* s.put(copy, owner)
    yield* s.put(row, owner)
    yield* s.finish(end, owner)
    expect(yield* read(s, copy)).toEqual(copy)
    expect((yield* read(s)).state).toBe("done")
  }))

check("an attempt heartbeat cannot refresh the run lease", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    yield* pulse(s, 2)
    const runs = yield* Runs.RunStore
    expect((yield* runs.get("r")).heartbeatAtMs).toBe(1)
    expect((yield* read(s)).heartbeatAtMs).toBe(20)
  }))

check("a run heartbeat cannot advance an attempt checkpoint clock", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    const runs = yield* Runs.RunStore
    yield* runs.heartbeat("r", owner, 40)
    expect(yield* read(s)).toEqual(rich)
  }))

check("a JSON null heartbeat clears an existing checkpoint without deleting the field", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    yield* pulse(s, null)
    expect(yield* read(s)).toStrictEqual({ ...rich, heartbeatAtMs: 20, checkpoint: null })
  }))

check("a failed heartbeat encoding cannot move time ahead of the checkpoint", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    expect(yield* Effect.flip(pulse(s, { nested: BigInt(1) }))).toMatchObject({ code: "invalid_attempt" })
    expect(yield* read(s)).toEqual(rich)
  }))

check("checkpoint mutation on the caller side is detached from durable storage", (s) =>
  Effect.gen(function*() {
    const checkpoint = { items: [1] }
    yield* s.put({ ...row, checkpoint }, owner)
    checkpoint.items.push(2)
    expect((yield* read(s)).checkpoint).toEqual({ items: [1] })
  }))

check("an explicitly undefined patch keeps all existing payloads", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    yield* s.patch(id, { checkpoint: undefined, error: undefined, meta: undefined, outcome: undefined }, owner)
    expect(yield* read(s)).toEqual(rich)
  }))

check("falsy patch payloads replace prior values independently of SQL absence", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    const patch = { checkpoint: 0, outcome: false, error: "", meta: null }
    yield* s.patch(id, patch, owner)
    expect(yield* read(s)).toStrictEqual({ ...rich, ...patch })
  }))

check("nested metadata replacement does not merge obsolete keys", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    yield* s.patch(id, { meta: { v: 1, extra: 2 } }, owner)
    yield* s.patch(id, { meta: { v: 2 } }, owner)
    expect((yield* read(s)).meta).toEqual({ v: 2 })
  }))

check("failed serialization of the last patch field aborts all earlier replacements", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    const cycle: unknown[] = []
    cycle.push(cycle)
    expect(yield* Effect.flip(s.patch(id, { checkpoint: 0, outcome: 0, error: 0, meta: cycle }, owner))).toMatchObject({
      code: "invalid_attempt"
    })
    expect(yield* read(s)).toEqual(rich)
  }))

check("a terminal attempt can receive evidence without changing its finish time", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    yield* s.finish(end, owner)
    expect(yield* s.patch(id, { meta: { verified: true } }, owner)).toEqual({ _tag: "Patched" })
    expect(yield* read(s)).toEqual({ ...rich, ...end, meta: { verified: true } })
  }))

check("explicit nulls override earlier evidence during finish", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    const finish = { ...end, error: null, meta: null, outcome: null }
    yield* s.finish(finish, owner)
    expect(yield* read(s)).toStrictEqual({ ...rich, ...finish })
  }))

check("a failed finish leaves the attempt live for retry without partial evidence", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    expect(yield* Effect.flip(s.finish({ ...end, error: 0, outcome: 0, meta: BigInt(5) }, owner))).toMatchObject({
      code: "invalid_attempt"
    })
    expect(yield* read(s)).toEqual(rich)
    expect(yield* s.finish(end, owner)).toEqual({ _tag: "Finished" })
  }))

check("the heartbeat classifier prefers a lost fence over a terminal state", (s) =>
  Effect.gen(function*() {
    yield* s.put({ ...row, ...end }, owner)
    expect(yield* s.heartbeat("r", "step", 0, other, 40, 1)).toEqual({ _tag: "FenceLost" })
    expect(yield* read(s)).toEqual({ ...row, ...end })
  }))

check("a missing attempt takes priority over an incorrect patch owner", (s) =>
  Effect.gen(function*() {
    expect(yield* s.patch(id, { meta: 1 }, other)).toEqual({ _tag: "NotFound" })
    expect(Option.isNone(yield* s.get(id))).toBe(true)
  }))

check("a missing finish target is not misreported as a stale lease", (s) =>
  Effect.gen(function*() {
    expect(yield* s.finish(end, other)).toEqual({ _tag: "NotFound" })
  }))

check("settlement after run closure loses the fence even for an already finished step", (s) =>
  Effect.gen(function*() {
    yield* s.put({ ...row, ...end }, owner)
    const runs = yield* Runs.RunStore
    yield* runs.transitionOwned("r", owner, "completed")
    expect(yield* s.finish({ ...end, state: "failed" }, owner)).toEqual({ _tag: "FenceLost" })
    expect(yield* read(s)).toEqual({ ...row, ...end })
  }))

check("an upsert replaces the entire terminal row including absent optional columns", (s) =>
  Effect.gen(function*() {
    yield* s.put({ ...rich, ...end }, owner)
    const writer = yield* Attempts.makeWith({ putMode: "upsert" })
    expect(yield* writer.put(row, owner)).toEqual({ _tag: "Upserted" })
    expect(yield* read(s)).toStrictEqual(row)
    expect(yield* pulse(s)).toEqual({ _tag: "Updated" })
  }))

check("identical upserts still report replacement and leave insert policy independent", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    const writer = yield* Attempts.makeWith({ putMode: "upsert" })
    expect(yield* writer.put(row, owner)).toEqual({ _tag: "Upserted" })
    expect(yield* s.put(row, owner)).toEqual({ _tag: "ExistingSame" })
  }))

check("an invalid replacement leaves the prior attempt available to readers", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    const writer = yield* Attempts.makeWith({ putMode: "upsert", maxCheckpointBytes: 3 })
    expect(yield* Effect.flip(writer.put({ ...row, checkpoint: 1000 }, owner))).toMatchObject({
      code: "invalid_attempt"
    })
    expect(yield* read(s)).toEqual(rich)
  }))

check("upserting one retry cannot overwrite its predecessor", (s) =>
  Effect.gen(function*() {
    yield* s.put(rich, owner)
    const next = { ...row, attempt: 1 }
    yield* s.put(next, owner)
    const writer = yield* Attempts.makeWith({ putMode: "upsert" })
    yield* writer.put({ ...next, state: "error" }, owner)
    expect(yield* read(s)).toEqual(rich)
    expect((yield* read(s, next)).state).toBe("error")
  }))

check("upsert cannot create a row in an existing suspended run", (s) =>
  Effect.gen(function*() {
    const writer = yield* Attempts.makeWith({ putMode: "upsert" })
    const runs = yield* Runs.RunStore
    yield* runs.transitionOwned("r", owner, "suspended")
    expect(yield* writer.put(row, owner)).toEqual({ _tag: "FenceLost" })
    expect(Option.isNone(yield* s.get(id))).toBe(true)
  }))

check("the checkpoint limit is inclusive for multibyte JSON text", (s) =>
  Effect.gen(function*() {
    const writer = yield* Attempts.makeWith({ maxCheckpointBytes: 6 })
    yield* writer.put({ ...row, checkpoint: "🙂" }, owner)
    expect((yield* read(s)).checkpoint).toBe("🙂")
    expect(yield* Effect.flip(pulse(writer, "🙂a"))).toMatchObject({ code: "invalid_attempt" })
    expect(yield* read(s)).toEqual({ ...row, checkpoint: "🙂" })
  }))

check("checkpoint limits include JSON escaping overhead on patch", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    const writer = yield* Attempts.makeWith({ maxCheckpointBytes: 3 })
    expect(yield* Effect.flip(writer.patch(id, { checkpoint: "\n", meta: 0 }, owner))).toMatchObject({
      code: "invalid_attempt"
    })
    expect(yield* read(s)).toEqual(row)
  }))

check("a stricter writer can pulse without re-encoding an existing large checkpoint", (s) =>
  Effect.gen(function*() {
    yield* s.put({ ...row, checkpoint: "previous" }, owner)
    const writer = yield* Attempts.makeWith({ maxCheckpointBytes: 1 })
    expect(yield* pulse(writer)).toEqual({ _tag: "Updated" })
    expect(yield* read(s)).toEqual({ ...row, heartbeatAtMs: 20, checkpoint: "previous" })
  }))

check("the checkpoint budget excludes finish evidence", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    const writer = yield* Attempts.makeWith({ maxCheckpointBytes: 1 })
    const finish = { ...end, error: "reason", outcome: [1, 2], meta: { reason: "cancelled" } }
    yield* writer.finish(finish, owner)
    expect(yield* read(s)).toEqual({ ...row, ...finish })
  }))

check("explicit JSON null consumes four bytes of the checkpoint budget", (s) =>
  Effect.gen(function*() {
    const writer = yield* Attempts.makeWith({ maxCheckpointBytes: 3 })
    expect(yield* Effect.flip(writer.put({ ...row, checkpoint: null }, owner))).toMatchObject({
      code: "invalid_attempt"
    })
    expect(yield* writer.put(row, owner)).toEqual({ _tag: "Inserted" })
    expect(yield* read(s)).toStrictEqual(row)
  }))

check("a custom vocabulary replaces the default running predicate", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    const writer = yield* Attempts.makeWith({ inProgressStates: ["active"] })
    expect(yield* pulse(writer)).toEqual({ _tag: "StateChanged" })
    expect(yield* writer.finish(end, owner)).toEqual({ _tag: "StateChanged" })
    expect(yield* read(s)).toEqual(row)
  }))

check("a later member of the active vocabulary supports both checkpoint and finish", (s) =>
  Effect.gen(function*() {
    yield* s.put({ ...row, state: "retrying" }, owner)
    const writer = yield* Attempts.makeWith({ inProgressStates: ["active", "retrying"] })
    expect(yield* pulse(writer, 2)).toEqual({ _tag: "Updated" })
    expect(yield* writer.finish(end, owner)).toEqual({ _tag: "Finished" })
    expect(yield* read(s)).toEqual({ ...row, ...end, heartbeatAtMs: 20, checkpoint: 2 })
  }))

check("a default active name can be a terminal target for a custom writer", (s) =>
  Effect.gen(function*() {
    yield* s.put({ ...row, state: "active" }, owner)
    const writer = yield* Attempts.makeWith({ inProgressStates: ["active"] })
    expect(yield* writer.finish({ ...end, state: "running" }, owner)).toEqual({ _tag: "Finished" })
    expect(yield* pulse(writer)).toEqual({ _tag: "StateChanged" })
    expect(yield* read(s)).toEqual({ ...row, finishedAtMs: 30 })
  }))

check(
  "vocabulary matching is case-sensitive while evidence patches remain state-independent",
  (s) =>
    Effect.gen(function*() {
      yield* s.put({ ...row, state: "ACTIVE" }, owner)
      const writer = yield* Attempts.makeWith({ inProgressStates: ["active"] })
      expect(yield* pulse(writer)).toEqual({ _tag: "StateChanged" })
      expect(yield* writer.patch(id, { meta: "late" }, owner)).toEqual({ _tag: "Patched" })
      expect(yield* read(s)).toEqual({ ...row, state: "ACTIVE", meta: "late" })
    })
)

check("late heartbeats preserve the newer timestamp and matching checkpoint", (s) =>
  Effect.gen(function*() {
    yield* s.put(row, owner)
    expect(yield* s.heartbeat("r", "step", 0, owner, 200, { cursor: 2 })).toEqual({ _tag: "Updated" })
    expect(yield* s.heartbeat("r", "step", 0, owner, 100, { cursor: 1 })).toEqual({ _tag: "Updated" })
    expect(yield* read(s)).toEqual({ ...row, heartbeatAtMs: 200, checkpoint: { cursor: 2 } })
    yield* s.heartbeat("r", "step", 0, owner, 200, null)
    expect(yield* read(s)).toEqual({ ...row, heartbeatAtMs: 200, checkpoint: null })
    yield* s.heartbeat("r", "step", 0, owner, 300)
    expect(yield* read(s)).toEqual({ ...row, heartbeatAtMs: 300, checkpoint: null })
  }))
