import { it } from "@effect/vitest"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Effect, Layer } from "effect"
import type * as Scope from "effect/Scope"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import { Journal, type Service } from "../src/Journal.ts"
import type { Input, RunId, Seq, SourceId, SourceSeq } from "../src/JournalEvent.ts"
import * as Migrations from "../src/Migrations.ts"
import * as SqlJournal from "../src/SqlJournal.ts"
import * as TestJournal from "../src/test/TestJournal.ts"

export const run = "run" as RunId
export const other = "other" as RunId
export const seq = (n: number) => n as Seq
export const owner = { hostId: "test", pid: 1, nonce: "local" }
export const event = (n: number, source = "one", runId = run): Input => ({
  runId,
  sourceId: source as SourceId,
  sourceSeq: n as SourceSeq,
  eventType: "added",
  payload: { amount: n }
})
export const auto = (source = "one", runId = run): Input => ({
  runId,
  sourceId: source as SourceId,
  eventType: "next",
  payload: {}
})
export const page = (j: Service, runId = run) => j.entries({ runId, limit: 100 })
export const append = (j: Service, n: number, runId = run) =>
  Effect.forEach(Array.from({ length: n }, (_, i) => i), (i) => j.emitDurableUnfenced(event(i, "one", runId)))

type Case<E> = (j: Service) => Effect.Effect<void, E, Scope.Scope>
export const check = <E>(title: string, body: Case<E>) =>
  it.effect(title, () => Effect.flatMap(Journal, body).pipe(Effect.provide(TestJournal.layer()), Effect.scoped))

// Minimal local run table used by the production checkpoint writer.
const runs = Layer.effectDiscard(Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE flows_runs (
    run_id TEXT PRIMARY KEY, status TEXT NOT NULL, owner_host_id TEXT,
    owner_pid INTEGER, owner_nonce TEXT)`
  for (const id of [run, other]) {
    yield* sql`INSERT INTO flows_runs VALUES (${id}, 'running', ${owner.hostId}, ${owner.pid}, ${owner.nonce})`
  }
}))
const database = Layer.provideMerge(runs, Layer.provideMerge(Migrations.layer, TestDatabase.layer))
const owned = SqlJournal.layer({ capacity: 64, overflow: "reject" }).pipe(Layer.provide(database))
export const withHistory = <E>(title: string, body: Case<E>) =>
  it.effect(title, () =>
    Effect.gen(function*() {
      const j = yield* Journal
      yield* append(j, 6)
      yield* body(j)
    }).pipe(Effect.provide(owned), Effect.scoped))
export const save = (j: Service, n: number, state: unknown = { sum: n }, runId = run) =>
  j.checkpoint({ runId, seq: seq(n), state }, owner)
export const trim = (j: Service, n: number) => j.compact({ runId: run, upTo: seq(n) }, owner)
