import { expect } from "@effect/vitest"
import { Effect, Option, Stream } from "effect"
import { append, auto, event, other, owner, page, run, save, seq, trim, withHistory } from "./LedgerFixtures.ts"

withHistory("new journal activity alone cannot create an implicit checkpoint", (j) =>
  Effect.gen(function*() {
    expect(Option.isNone(yield* j.latestCheckpoint(run))).toBe(true)
  }))
withHistory("an older backfill cannot supersede a higher checkpoint", (j) =>
  Effect.gen(function*() {
    const high = yield* save(j, 4)
    yield* save(j, 1)
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run))).toEqual(high)
  }))
withHistory("replacing a lower checkpoint leaves the latest checkpoint untouched", (j) =>
  Effect.gen(function*() {
    yield* save(j, 1)
    const high = yield* save(j, 5)
    yield* save(j, 1, "revision")
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run))).toEqual(high)
  }))
withHistory("explicitly null state is distinguishable from a missing checkpoint", (j) =>
  Effect.gen(function*() {
    yield* save(j, 0, null)
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run)).state).toBeNull()
  }))
withHistory("later caller edits cannot change persisted nested checkpoint data", (j) =>
  Effect.gen(function*() {
    const state = { names: ["initial"] }
    yield* save(j, 2, state)
    state.names.push("later")
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run)).state).toEqual({ names: ["initial"] })
  }))
withHistory("a committed target must belong to the checkpoint's own run", (j) =>
  Effect.gen(function*() {
    const failure = yield* Effect.flip(save(j, 3, "other", other))
    expect(failure.code).toBe("checkpoint_invalid")
    expect(Option.isNone(yield* j.latestCheckpoint(other))).toBe(true)
  }))
withHistory("a checkpoint may follow its entry inside the same transaction", (j) =>
  Effect.gen(function*() {
    const saved = yield* j.transact(Effect.gen(function*() {
      const receipt = yield* j.emitDurable(event(6), owner)
      return yield* save(j, receipt.seq, { count: 7 })
    }))
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run))).toEqual(saved)
  }))
withHistory("a manual checkpoint cannot skip an earlier queued entry", (j) =>
  Effect.gen(function*() {
    const target = yield* j.transact(Effect.gen(function*() {
      yield* j.emitLossy(event(6, "queued"))
      const later = yield* j.emitDurableUnfenced(event(7))
      const result = yield* save(j, later.seq).pipe(Effect.match({
        onFailure: (failure) => failure.code,
        onSuccess: () => "saved"
      }))
      expect(result).toBe("checkpoint_invalid")
      expect(Option.isNone(yield* j.latestCheckpoint(run))).toBe(true)
      expect((yield* save(j, 5)).seq).toBe(5)
      return later.seq
    }))
    yield* j.flush
    const state = (yield* page(j)).entries.map((entry) => entry.seq)
    expect(state).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    yield* save(j, target, state)
    yield* trim(j, target)
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run)).state).toEqual(state)
  }))
withHistory("aborting a checkpoint replacement recovers the previous state", (j) =>
  Effect.gen(function*() {
    const original = yield* save(j, 3, "old")
    yield* Effect.flip(j.transact(save(j, 3, "new").pipe(Effect.andThen(Effect.fail("cancel")))))
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run))).toEqual(original)
  }))
withHistory("checkpointing does not allocate an extra canonical or source sequence", (j) =>
  Effect.gen(function*() {
    yield* save(j, 3)
    expect(yield* j.emitDurable(auto(), owner)).toMatchObject({ seq: 6, sourceSeq: 6 })
  }))
withHistory("trimming to sequence zero marks the checkpoint without losing an entry", (j) =>
  Effect.gen(function*() {
    yield* save(j, 0)
    expect(yield* trim(j, 0)).toEqual({ runId: run, checkpointSeq: 0, deleted: 0 })
    expect((yield* page(j)).entries).toHaveLength(6)
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run)).compactedAtMs).not.toBeNull()
  }))
withHistory("an explicit older compaction does not mark a later checkpoint compacted", (j) =>
  Effect.gen(function*() {
    yield* save(j, 2)
    const newer = yield* save(j, 5)
    expect((yield* trim(j, 2)).deleted).toBe(2)
    expect(Option.getOrThrow(yield* j.latestCheckpoint(run))).toEqual(newer)
  }))
withHistory("default compaction chooses highest sequence despite write order", (j) =>
  Effect.gen(function*() {
    yield* save(j, 4)
    yield* save(j, 2)
    expect(yield* j.compact({ runId: run }, owner)).toEqual({ runId: run, checkpointSeq: 4, deleted: 4 })
  }))
withHistory("the second floor advance counts only newly removed entries", (j) =>
  Effect.gen(function*() {
    yield* save(j, 2)
    yield* save(j, 5)
    yield* trim(j, 2)
    expect((yield* trim(j, 5)).deleted).toBe(3)
  }))
withHistory("a superseded checkpoint cannot be selected after advancing the floor", (j) =>
  Effect.gen(function*() {
    yield* save(j, 1)
    yield* save(j, 4)
    yield* trim(j, 4)
    expect((yield* Effect.flip(trim(j, 1))).code).toBe("checkpoint_invalid")
    expect((yield* Effect.flip(page(j))).checkpointSeq).toBe(4)
  }))
withHistory("an explicit target between two saved points is not rounded down", (j) =>
  Effect.gen(function*() {
    yield* save(j, 1)
    yield* save(j, 5)
    expect((yield* Effect.flip(trim(j, 4))).code).toBe("checkpoint_invalid")
    expect((yield* page(j)).entries).toHaveLength(6)
  }))
withHistory("the cursor immediately before the floor returns the checkpoint row", (j) =>
  Effect.gen(function*() {
    yield* save(j, 3)
    yield* trim(j, 3)
    const result = yield* j.entries({ runId: run, after: seq(2), limit: 1 })
    expect(result).toMatchObject({ hasMore: true, entries: [{ seq: 3 }] })
  }))
withHistory(
  "read failures identify the actual floor even with a newer untrimmed checkpoint",
  (j) =>
    Effect.gen(function*() {
      yield* save(j, 3)
      yield* trim(j, 3)
      yield* save(j, 5)
      expect(yield* Effect.flip(page(j))).toMatchObject({ code: "compacted", checkpointSeq: 3 })
    })
)
withHistory("a replay positioned on a compacted head sees an empty suffix", (j) =>
  Effect.gen(function*() {
    yield* save(j, 5)
    yield* trim(j, 5)
    expect(yield* j.entries({ runId: run, after: seq(5), limit: 1 })).toEqual({ entries: [], hasMore: false })
  }))
withHistory("the surviving checkpoint event remains deduplicable", (j) =>
  Effect.gen(function*() {
    yield* save(j, 4)
    yield* trim(j, 4)
    expect(yield* j.emitDurable(event(4), owner)).toMatchObject({ _tag: "Duplicate", seq: 4 })
  }))
withHistory("compaction cannot remove a sibling run's entries or checkpoints", (j) =>
  Effect.gen(function*() {
    yield* append(j, 3, other)
    const sibling = yield* save(j, 1, "sibling", other)
    yield* save(j, 5)
    yield* trim(j, 5)
    expect(Option.getOrThrow(yield* j.latestCheckpoint(other))).toEqual(sibling)
    expect((yield* page(j, other)).entries.map((e) => e.seq)).toEqual([0, 1, 2])
  }))
withHistory("a stream opened at floor minus one replays the retained event and tail", (j) =>
  Effect.gen(function*() {
    yield* save(j, 4)
    yield* trim(j, 4)
    const entries = yield* j.stream({ runId: run, afterSequence: seq(3) }).pipe(Stream.take(2), Stream.runCollect)
    expect(entries.map((e) => e.seq)).toEqual([4, 5])
  }))
withHistory("an aborted second compaction leaves the earlier floor in effect", (j) =>
  Effect.gen(function*() {
    yield* save(j, 2)
    yield* trim(j, 2)
    yield* save(j, 5)
    yield* Effect.flip(j.transact(trim(j, 5).pipe(Effect.andThen(Effect.fail("stop")))))
    expect((yield* Effect.flip(page(j))).checkpointSeq).toBe(2)
    expect((yield* trim(j, 5)).deleted).toBe(3)
  }))
