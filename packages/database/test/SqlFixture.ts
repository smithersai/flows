import { it } from "@effect/vitest"
import { Effect } from "effect"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import * as Durable from "../src/DurableWriter.ts"
import * as M from "../src/Migrations.ts"
import * as TestDatabase from "../src/test/TestDatabase.ts"

export const db = <E>(
  title: string,
  body: (sql: SqlClient.SqlClient, writer: Durable.Service) => Effect.Effect<void, E, SqlClient.SqlClient>
) =>
  it.effect(title, () =>
    Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const writer = yield* Durable.DurableWriter
      yield* body(sql, writer)
    }).pipe(Effect.provide(TestDatabase.layer)))

export const block = (migrations: M.MigrationSet["migrations"], idOffset = 0, namespace = "store"): M.MigrationSet => ({
  migrations,
  idOffset,
  namespace
})
export const plan = (...ids: ReadonlyArray<number>) =>
  block(Object.fromEntries(ids.map((id) => [`${id}_step`, Effect.void])))
export const history = (sql: SqlClient.SqlClient) =>
  sql<{ migration_id: number; name: string }>`SELECT migration_id, name FROM ${sql(M.table)} ORDER BY migration_id`
export const ids = (sql: SqlClient.SqlClient) =>
  history(sql).pipe(Effect.map((rows) => rows.map((r) => r.migration_id)))
