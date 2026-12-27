import { expect, it } from "@effect/vitest"
import { DurableWriter, type Service as WriterService } from "@smthrs/database/DurableWriter"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Deferred, Effect, Layer } from "effect"
import { Journal } from "../src/Journal.ts"
import * as Migrations from "../src/Migrations.ts"
import * as SqlJournal from "../src/SqlJournal.ts"
import { event, page, run, seq } from "./LedgerFixtures.ts"

// Hold just the first batch before its transaction begins, leaving the
// database free for the intervening durable append.
function heldWriter(ready: Deferred.Deferred<void>, release: Deferred.Deferred<void>) {
  const gate = Layer.effect(
    DurableWriter,
    Effect.map(DurableWriter, (writer) => {
      let first = true
      const write: WriterService["write"] = (body) => {
        if (!first) return writer.write(body)
        first = false
        return Deferred.succeed(ready, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(writer.write(body))
        )
      }
      return DurableWriter.of({ write })
    })
  )
  const database = Layer.provideMerge(gate, Layer.provideMerge(Migrations.layer, TestDatabase.layer))
  return SqlJournal.layer({ capacity: 8, overflow: "reject" }).pipe(Layer.provide(database))
}

it.effect("a cursor skipping the pending coordinate can read a later committed event", () => {
  const ready = Deferred.makeUnsafe<void>(), release = Deferred.makeUnsafe<void>()
  return Effect.gen(function*() {
    const j = yield* Journal
    const pending = yield* j.emitLossy(event(1))
    yield* Deferred.await(ready)
    const later = yield* j.emitDurableUnfenced(event(2))
    const visible = yield* j.entries({ runId: run, after: seq(pending.seq), limit: 1 })
    expect(visible.entries.map((e) => e.seq)).toEqual([later.seq])
    yield* Deferred.succeed(release, undefined)
    yield* j.flush
    expect((yield* page(j)).entries.map((e) => e.seq)).toEqual([pending.seq, later.seq])
  }).pipe(
    Effect.ensuring(Deferred.succeed(release, undefined)),
    Effect.provide(heldWriter(ready, release)),
    Effect.scoped
  )
})

it.effect("failed queued conflict preserves the winning durable identity for retries", () => {
  const ready = Deferred.makeUnsafe<void>(), release = Deferred.makeUnsafe<void>()
  return Effect.gen(function*() {
    const j = yield* Journal
    yield* j.emitLossy(event(1))
    yield* Deferred.await(ready)
    const winner = { ...event(1), payload: "durable" }
    const receipt = yield* j.emitDurableUnfenced(winner)
    yield* Deferred.succeed(release, undefined)
    expect((yield* Effect.flip(j.flush)).code).toBe("idempotency_conflict")
    expect(yield* j.emitLossy(winner)).toMatchObject({ _tag: "Duplicate", seq: receipt.seq, status: "committed" })
    expect((yield* page(j)).entries).toMatchObject([{ payload: "durable" }])
  }).pipe(
    Effect.ensuring(Deferred.succeed(release, undefined)),
    Effect.provide(heldWriter(ready, release)),
    Effect.scoped
  )
})
