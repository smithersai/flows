import { Effect } from "effect"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import { bench } from "vitest"
import * as D from "../src/DurableWriter.ts"
import * as Retry from "../src/internal/WriteRetry.ts"
import * as M from "../src/Migrations.ts"
import * as TestDatabase from "../src/test/TestDatabase.ts"
import { block, plan } from "./SqlFixture.ts"

const budget = { time: 250, warmupTime: 60, throws: true }
const check = (ok: boolean) => {
  if (!ok) throw new Error("unexpected database benchmark result")
}
const measure = <E>(
  title: string,
  body: (sql: SqlClient.SqlClient, w: D.Service) => Effect.Effect<void, E, SqlClient.SqlClient>
) => {
  const program = Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const writer = yield* D.DurableWriter
    yield* body(sql, writer)
  }).pipe(Effect.provide(TestDatabase.layer))
  bench(title, async () => {
    await Effect.runPromise(program)
  }, budget)
}

const steps = Array.from({ length: 128 }, (_, i) => i)
const sets = Array.from({ length: 8 }, (_, i) => block(plan(...steps.slice(0, 16)).migrations, i * M.idBlock, "p" + i))
  .reverse()
measure("bootstrap 128 migrations across eight unordered packages", () =>
  Effect.gen(function*() {
    const applied = yield* M.run(sets)
    check(applied.length === 128 && applied[127]?.[0] === 7015)
  }))
measure("resolve ten no-op deployments after a 128-row bootstrap", () =>
  Effect.gen(function*() {
    yield* M.run(sets)
    for (let i = 0; i < 10; i++) check((yield* M.run(sets)).length === 0)
  }))
measure("append one migration per deployment after a sparse bootstrap", () =>
  Effect.gen(function*() {
    yield* M.run([plan(...steps)])
    for (const n of [1001, 2001, 3001, 4001]) check((yield* M.run([plan(n)]))[0]?.[0] === n)
  }))
measure("detect a late backfill below a high-water mark", () =>
  Effect.gen(function*() {
    yield* M.run([plan(1000)])
    const bad = M.loader([plan(...steps)])
    for (let i = 0; i < 16; i++) check((yield* Effect.flip(bad)).kind === "BadState")
  }))
const items = steps.map((n) => ({ n }))
measure("commit one batch of 128 rows with an affected-row check", (sql, w) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE entries(n INTEGER PRIMARY KEY)`
    const raw = yield* w.write(sql`INSERT INTO entries ${sql.insert(items)}`.raw)
    check((yield* D.affectedRows(raw)) === 128)
  }))
measure("commit 128 individual statements in one transaction", (sql, w) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE entries(n INTEGER PRIMARY KEY)`
    yield* w.write(Effect.forEach(steps, (n) => sql`INSERT INTO entries VALUES(${n})`, { discard: true }))
    check((yield* sql<{ n: number }>`SELECT count(*) AS n FROM entries`)[0]?.n === 128)
  }))
measure("commit 32 isolated transactions on a shared connection", (sql, w) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE entries(n INTEGER PRIMARY KEY)`
    for (const n of steps.slice(0, 32)) yield* w.write(sql`INSERT INTO entries VALUES(${n})`)
    check((yield* sql<{ n: number }>`SELECT count(*) AS n FROM entries`)[0]?.n === 32)
  }))
measure("alternate release and rollback across 32 savepoints", (sql, w) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE entries(n INTEGER PRIMARY KEY)`
    yield* w.write(Effect.gen(function*() {
      for (const n of steps.slice(0, 32)) {
        const put = sql`INSERT INTO entries VALUES(${n})`
        if (n % 2 === 0) yield* w.write(put)
        else yield* Effect.flip(w.write(put.pipe(Effect.andThen(Effect.fail("discard")))))
      }
    }))
    check((yield* sql<{ n: number }>`SELECT count(*) AS n FROM entries`)[0]?.n === 16)
  }))
const mixed = steps.map((n) => n % 2 === 0 ? { changes: n } : { rowCount: n })
bench("decode 128 alternating SQLite and Postgres results", () => {
  const sum = Effect.runSync(Effect.forEach(mixed, D.affectedRows)).reduce((a, b) => a + b, 0)
  check(sum === 8128)
}, budget)
const nested = steps.reduce<unknown>((cause) => ({ cause }), { code: "40P01" })
bench("classify a deadlock across 128 nested store wrappers", () => {
  check(Retry.isRetryableWriteError(nested))
}, budget)
