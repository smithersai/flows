import { expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as D from "../src/DurableWriter.ts"
import * as M from "../src/Migrations.ts"
import * as NodeDatabase from "../src/node/NodeDatabase.ts"
import { block, ids, plan } from "./SqlFixture.ts"

const connect = (filename: string) =>
<A, E>(
  program: (sql: SqlClient.SqlClient, w: D.Service) => Effect.Effect<A, E, SqlClient.SqlClient>
) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    return yield* program(sql, D.make(sql))
  }).pipe(Effect.provide(NodeDatabase.layer({ filename })))

const restart = <E>(
  title: string,
  program: (open: ReturnType<typeof connect>, file: string) => Effect.Effect<void, E>
) =>
  it.effect(title, () =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "flows-restart-"))
      const file = join(dir, "store.sqlite")
      try {
        yield* program(connect(file), file)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }))

const base = block({
  "0_create": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE entries(id INTEGER PRIMARY KEY, payload TEXT)`
    yield* sql`INSERT INTO entries VALUES(1,'seed')`
  })
})
const initialize = () => M.run([base])
const records = (sql: SqlClient.SqlClient) => sql`SELECT id,payload FROM entries ORDER BY id`
const seed = { id: 1, payload: "seed" }

restart("a zero bootstrap survives reopening with a new package at a higher offset", (open) =>
  Effect.gen(function*() {
    yield* open(initialize)
    const upgrade = yield* open((sql) =>
      M.run([base, block({ "0_index": Effect.asVoid(sql`CREATE INDEX by_payload ON entries(payload)`) }, 10, "search")])
    )
    expect(upgrade).toEqual([[10, "search_index"]])
    expect(yield* open(ids)).toEqual([0, 10])
  }))

restart("a rolled-back schema and seed can be installed on a later process start", (open) =>
  Effect.gen(function*() {
    const broken = block({ "1_fail": Effect.fail("migration failure") }, 100, "late")
    expect(Exit.isFailure(yield* Effect.exit(open(() => M.run([base, broken]))))).toBe(true)
    expect(yield* open(initialize)).toEqual([[0, "store_create"]])
    expect(yield* open(records)).toEqual([seed])
  }))

restart(
  "a stale package is refused after a different process advances the high-water mark",
  (open) =>
    Effect.gen(function*() {
      yield* open(() => M.run([plan(1, 9)]))
      const exit = yield* Effect.exit(open(() => M.run([plan(1, 3)])))
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* open(ids)).toEqual([1, 9])
    })
)

restart("a failed upgrade preserves the last good schema across restarts", (open) =>
  Effect.gen(function*() {
    yield* open(initialize)
    const failure = yield* Effect.exit(open((sql) =>
      M.run([block({
        "1_change": Effect.asVoid(sql`ALTER TABLE entries RENAME COLUMN payload TO body`),
        "2_stop": Effect.fail("stop")
      })])
    ))
    expect(Exit.isFailure(failure)).toBe(true)
    expect(yield* open(records)).toEqual([seed])
    expect(yield* open(ids)).toEqual([0])
  }))

restart("a committed application write survives an idempotent reinstall", (open) =>
  Effect.gen(function*() {
    yield* open(initialize)
    yield* open((sql, w) => w.write(sql`UPDATE entries SET payload='edited' WHERE id=1`))
    expect(yield* open(initialize)).toEqual([])
    expect(yield* open(records)).toEqual([{ id: 1, payload: "edited" }])
  }))

restart("a failed nested batch cannot leak a provisional row into a reopened file", (open) =>
  Effect.gen(function*() {
    yield* open(initialize)
    yield* open((sql, w) =>
      Effect.flip(
        w.write(w.write(sql`INSERT INTO entries VALUES(2,'draft')`).pipe(Effect.andThen(Effect.fail("discard"))))
      )
    )
    expect(yield* open(records)).toEqual([seed])
  }))

restart("a native sqlite reader sees the new history and rows in one commit", (open, file) =>
  Effect.gen(function*() {
    yield* open(initialize)
    const native = new DatabaseSync(file, { readOnly: true })
    try {
      expect(native.prepare("SELECT name FROM flows_migrations").all()).toEqual([{ name: "store_create" }])
      expect(native.prepare("SELECT * FROM entries").all()).toEqual([seed])
    } finally {
      native.close()
    }
  }))

restart(
  "a file modified by another SQLite client is preserved across an upgrade",
  (open, file) =>
    Effect.gen(function*() {
      yield* open(initialize)
      const native = new DatabaseSync(file)
      try {
        native.prepare("INSERT INTO entries VALUES(2,?)").run("from native")
      } finally {
        native.close()
      }
      yield* open((sql) =>
        M.run([block({ "1_upgrade": Effect.asVoid(sql`UPDATE entries SET payload=upper(payload) WHERE id>1`) })])
      )
      expect(yield* open(records)).toEqual([seed, { id: 2, payload: "FROM NATIVE" }])
    })
)

restart(
  "a peer snapshot sees no uncommitted writes during a durable transaction",
  (open, file) =>
    Effect.gen(function*() {
      yield* open(initialize)
      const reader = new DatabaseSync(file, { readOnly: true })
      try {
        yield* open((sql, w) =>
          w.write(Effect.gen(function*() {
            yield* sql`UPDATE entries SET payload='changed'`
            expect(reader.prepare("SELECT payload FROM entries").get()).toEqual({ payload: "seed" })
          }))
        )
        expect(reader.prepare("SELECT payload FROM entries").get()).toEqual({ payload: "changed" })
      } finally {
        reader.close()
      }
    })
)

restart("a pinned WAL snapshot remains stable after the writer commits", (open, file) =>
  Effect.gen(function*() {
    yield* open(initialize)
    const reader = new DatabaseSync(file, { readOnly: true })
    try {
      reader.exec("BEGIN")
      const count = () => reader.prepare("SELECT count(*) AS n FROM entries").get()
      expect(count()).toEqual({ n: 1 })
      yield* open((sql, w) => w.write(sql`INSERT INTO entries VALUES(2,'new')`))
      expect(count()).toEqual({ n: 1 })
      reader.exec("COMMIT")
      expect(count()).toEqual({ n: 2 })
    } finally {
      reader.close()
    }
  }))

restart("a foreign-key cascade is durable while its direct delete count stays one", (open) =>
  Effect.gen(function*() {
    yield* open(initialize)
    yield* open((sql, w) =>
      Effect.gen(function*() {
        yield* sql`PRAGMA foreign_keys=ON`
        yield* sql`CREATE TABLE tags(owner INTEGER REFERENCES entries(id) ON DELETE CASCADE)`
        yield* sql`INSERT INTO tags VALUES(1),(1)`
        expect(yield* w.write(sql`DELETE FROM entries WHERE id=1`.raw.pipe(Effect.flatMap(D.affectedRows)))).toBe(1)
      })
    )
    expect(yield* open((sql) => sql`SELECT * FROM tags`)).toEqual([])
  }))

restart("dropping a secondary index and failing the write restores it on reopen", (open) =>
  Effect.gen(function*() {
    yield* open(initialize)
    yield* open((sql) => sql`CREATE UNIQUE INDEX unique_payload ON entries(payload)`)
    yield* open((sql, w) =>
      Effect.flip(w.write(sql`DROP INDEX unique_payload`.pipe(Effect.andThen(Effect.fail("abort")))))
    )
    const duplicate = yield* Effect.exit(open((sql, w) => w.write(sql`INSERT INTO entries VALUES(2,'seed')`)))
    expect(Exit.isFailure(duplicate)).toBe(true)
    expect(yield* open(records)).toEqual([seed])
  }))

restart(
  "the original index definition can run on a fresh connection after prepare failed",
  (open) =>
    Effect.gen(function*() {
      yield* open(() => M.run([]))
      const addIndex = (sql: SqlClient.SqlClient) =>
        M.run([block({ "2_index": Effect.asVoid(sql`CREATE INDEX by_payload ON entries(payload)`) })])
      expect(Exit.isFailure(yield* Effect.exit(open(addIndex)))).toBe(true)
      yield* open(initialize)
      expect(yield* open(addIndex)).toEqual([[2, "store_index"]])
      expect(yield* open(ids)).toEqual([0, 2])
    })
)
