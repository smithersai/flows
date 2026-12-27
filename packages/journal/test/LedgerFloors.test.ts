import { expect, it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Deferred, Effect, Fiber, Layer } from "effect"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import type * as Statement from "effect/unstable/sql/Statement"
import { Journal, type Service } from "../src/Journal.ts"
import * as Migrations from "../src/Migrations.ts"
import * as SqlJournal from "../src/SqlJournal.ts"
import { auto, run } from "./LedgerFixtures.ts"

const database = Layer.provideMerge(Migrations.layer, TestDatabase.layer)

// Pause after SQLite has answered the producer-floor query, before the writer
// can allocate. The emitter lives outside the journal's scope.
it.effect("closing during the first allocation read refuses admission and leaves no queued entry", () =>
  Effect.gen(function*() {
    const base = yield* SqlClient.SqlClient
    const ready = yield* Deferred.make<Service>()
    const close = yield* Deferred.make<void>()
    const paused = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    const client = new Proxy(base, {
      apply(target, receiver, args) {
        const statement = Reflect.apply(target, receiver, args) as Statement.Statement<unknown>
        if (typeof statement.compile !== "function" || !statement.compile()[0].includes("MAX(source_seq)")) {
          return statement
        }
        return statement.pipe(Effect.tap(() =>
          Effect.gen(function*() {
            yield* Deferred.succeed(paused, undefined)
            yield* Deferred.await(resume)
          })
        ))
      }
    })
    const lifetime = yield* Effect.gen(function*() {
      yield* Deferred.succeed(ready, yield* Journal)
      yield* Deferred.await(close)
    }).pipe(
      Effect.provide(SqlJournal.layer({ capacity: 4, overflow: "reject" })),
      Effect.provideService(SqlClient.SqlClient, client),
      Effect.scoped,
      Effect.forkChild({ startImmediately: true })
    )
    const j = yield* Deferred.await(ready)
    const pending = yield* Effect.forkChild(Effect.flip(j.emitLossy(auto())))
    yield* Deferred.await(paused)
    yield* Deferred.succeed(close, undefined)
    yield* Fiber.join(lifetime)
    yield* Deferred.succeed(resume, undefined)
    expect((yield* Fiber.join(pending)).code).toBe("journal_closed")
    const rows = yield* base`SELECT seq FROM flows_journal_events WHERE run_id = ${run}`
    expect(rows).toEqual([])
  }).pipe(Effect.provide(database)))
