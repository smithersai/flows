import { expect } from "@effect/vitest"
import { Effect, Exit, Fiber, Option } from "effect"
import { TestClock } from "effect/testing"
import * as SqlClient from "effect/unstable/sql/SqlClient"
import * as SQL from "effect/unstable/sql/SqlError"
import * as D from "../src/DurableWriter.ts"
import { db } from "./SqlFixture.ts"

const table = (sql: SqlClient.SqlClient) =>
  sql`CREATE TABLE items(n INTEGER PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0 CHECK(v>=0))`
const values = (sql: SqlClient.SqlClient) =>
  sql<{ n: number }>`SELECT n FROM items ORDER BY n`.pipe(Effect.map((rows) => rows.map((r) => r.n)))
const insert = (sql: SqlClient.SqlClient, n: number) => sql`INSERT INTO items(n) VALUES(${n})`
const abort = Effect.fail("cancel")
const busy = new SQL.SqlError({ reason: new SQL.UnknownError({ cause: { code: "SQLITE_BUSY_SNAPSHOT" } }) })
const timed = <A, E>(task: Effect.Effect<A, E>) =>
  Effect.gen(function*() {
    const fiber = yield* Effect.forkChild(task, { startImmediately: true })
    yield* Effect.yieldNow
    yield* TestClock.adjust("1 second")
    return yield* Fiber.join(fiber)
  })

db("a write is lazy and acquires no transaction until executed", (sql, w) =>
  Effect.gen(function*() {
    let ran = false
    const write = w.write(Effect.sync(() => {
      ran = true
    }))
    expect(ran).toBe(false)
    expect(Option.isNone(yield* Effect.serviceOption(sql.transactionService))).toBe(true)
    yield* write
    expect(ran).toBe(true)
  }))

db("a committed write returns the exact application result", (_, w) =>
  Effect.gen(function*() {
    const receipt = Object.freeze({ sequence: 7 })
    expect(yield* w.write(Effect.succeed(receipt))).toBe(receipt)
  }))

db("transaction service is scoped to a completed write", (sql, w) =>
  Effect.gen(function*() {
    const current = Effect.serviceOption(sql.transactionService)
    expect(Option.isSome(yield* w.write(current))).toBe(true)
    expect(Option.isNone(yield* current)).toBe(true)
  }))

db("failure releases the ambient transaction service", (sql, w) =>
  Effect.gen(function*() {
    yield* Effect.flip(w.write(abort))
    expect(Option.isNone(yield* Effect.serviceOption(sql.transactionService))).toBe(true)
    yield* w.write(table(sql))
    expect(yield* values(sql)).toEqual([])
  }))

db("a caller's failure object is not replaced by a database error", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    const failure = { _tag: "Conflict", id: 4 }
    const result = yield* Effect.flip(w.write(insert(sql, 4).pipe(Effect.andThen(Effect.fail(failure)))))
    expect(result).toBe(failure)
    expect(yield* values(sql)).toEqual([])
  }))

db("a previously normalized database error is not wrapped twice", (_, w) =>
  Effect.gen(function*() {
    const source = new D.DatabaseError({ code: "io", cause: new Error("offline") })
    expect(yield* Effect.flip(w.write(Effect.fail(source)))).toBe(source)
  }))

db("a failed write rolls back table creation", (sql, w) =>
  Effect.gen(function*() {
    yield* Effect.flip(w.write(table(sql).pipe(Effect.andThen(abort))))
    expect(yield* sql`SELECT name FROM sqlite_schema WHERE name='items'`).toHaveLength(0)
  }))

db("a rollback restores a dropped table and its records", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* insert(sql, 3)
    yield* Effect.flip(w.write(sql`DROP TABLE items`.pipe(Effect.andThen(abort))))
    expect(yield* values(sql)).toEqual([3])
  }))

db("a transaction reads its own inserts before commit", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    const seen = yield* w.write(insert(sql, 1).pipe(Effect.andThen(values(sql))))
    expect(seen).toEqual([1])
  }))

db("a duplicate key in the last statement unwinds a whole batch", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    const error = yield* Effect.flip(w.write(Effect.forEach([1, 2, 1], (n) => insert(sql, n))))
    expect(error).toBeInstanceOf(D.DatabaseError)
    expect(yield* values(sql)).toEqual([])
  }))

db("a CHECK failure restores the previously committed value", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* insert(sql, 3)
    expect(yield* Effect.flip(w.write(sql`UPDATE items SET v=-5`))).toBeInstanceOf(D.DatabaseError)
    expect(yield* sql`SELECT v FROM items`).toEqual([{ v: 0 }])
  }))

db("a nested commit remains provisional until its parent succeeds", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* Effect.flip(w.write(w.write(insert(sql, 1)).pipe(Effect.andThen(abort))))
    expect(yield* values(sql)).toEqual([])
  }))

db("a second failed savepoint does not undo the first successful sibling", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* w.write(Effect.gen(function*() {
      yield* w.write(insert(sql, 1))
      yield* Effect.flip(w.write(insert(sql, 2).pipe(Effect.andThen(abort))))
      yield* w.write(insert(sql, 3))
    }))
    expect(yield* values(sql)).toEqual([1, 3])
  }))

db("a failed middle scope undoes its successfully released child", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* w.write(Effect.gen(function*() {
      yield* insert(sql, 1)
      yield* Effect.flip(w.write(insert(sql, 2).pipe(Effect.andThen(w.write(insert(sql, 3))), Effect.andThen(abort))))
    }))
    expect(yield* values(sql)).toEqual([1])
  }))

db("a recovered inner defect leaves the parent's transaction usable", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* w.write(Effect.gen(function*() {
      const inner = w.write(insert(sql, 2).pipe(Effect.andThen(Effect.die("defect"))))
      expect(Exit.isFailure(yield* Effect.exit(inner))).toBe(true)
      yield* insert(sql, 1)
    }))
    expect(yield* values(sql)).toEqual([1])
  }))

db(
  "a constraint failure can be recovered at a savepoint before inserting a replacement",
  (sql, w) =>
    Effect.gen(function*() {
      yield* table(sql)
      yield* w.write(Effect.gen(function*() {
        yield* insert(sql, 1)
        yield* Effect.flip(w.write(insert(sql, 2).pipe(Effect.andThen(insert(sql, 1)))))
        yield* insert(sql, 2)
      }))
      expect(yield* values(sql)).toEqual([1, 2])
    })
)

db("a direct SQL transaction encloses writes from a separately constructed writer", (sql) =>
  Effect.gen(function*() {
    yield* table(sql)
    const other = D.make(sql)
    yield* Effect.flip(sql.withTransaction(other.write(insert(sql, 5)).pipe(Effect.andThen(abort))))
    expect(yield* values(sql)).toEqual([])
  }))

db("the outer writer owns the retry budget even with a distinct inner service", (sql) =>
  Effect.gen(function*() {
    let calls = 0
    const outer = D.make(sql, { maxAttempts: 1 })
    const inner = D.make(sql, { maxAttempts: 4 })
    const failure = yield* Effect.flip(outer.write(inner.write(Effect.suspend(() => {
      calls++
      return Effect.fail(busy)
    }))))
    expect(failure).toMatchObject({ code: "busy" })
    expect(calls).toBe(1)
  }))

db("a transient failure rolls back inserts before retrying the same primary key", (sql) =>
  Effect.gen(function*() {
    yield* table(sql)
    let attempt = 0
    const writer = D.make(sql, { maxAttempts: 2, maxDelayMs: 1 })
    const result = yield* timed(writer.write(Effect.gen(function*() {
      yield* insert(sql, 3)
      if (++attempt === 1) return yield* Effect.fail(busy)
      return attempt
    })))
    expect(result).toBe(2)
    expect(yield* values(sql)).toEqual([3])
  }))

db("a replay re-reads the original balance before computing an increment", (sql) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* insert(sql, 1)
    const reads: number[] = []
    const writer = D.make(sql, { maxAttempts: 3, maxDelayMs: 1 })
    yield* timed(writer.write(Effect.gen(function*() {
      const [row] = yield* sql<{ v: number }>`SELECT v FROM items`
      if (!row) throw new Error("missing seed")
      reads.push(row.v)
      yield* sql`UPDATE items SET v=v+1`
      if (reads.length < 3) yield* Effect.fail(busy)
    })))
    expect(reads).toEqual([0, 0, 0])
    expect(yield* sql`SELECT v FROM items`).toEqual([{ v: 1 }])
  }))

db("exhaustion rolls back every attempt including the last", (sql) =>
  Effect.gen(function*() {
    yield* table(sql)
    let attempts = 0
    const writer = D.make(sql, { maxAttempts: 3, maxDelayMs: 1 })
    const failure = yield* timed(Effect.flip(writer.write(Effect.gen(function*() {
      yield* insert(sql, ++attempts)
      return yield* Effect.fail(busy)
    }))))
    expect(failure).toMatchObject({ code: "busy" })
    expect(attempts).toBe(3)
    expect(yield* values(sql)).toEqual([])
  }))

db("a permanent application failure ends a partially used retry budget", (sql) =>
  Effect.gen(function*() {
    let calls = 0
    const writer = D.make(sql, { maxAttempts: 5, maxDelayMs: 1 })
    const error = yield* timed(Effect.flip(writer.write(Effect.gen(function*() {
      if (++calls === 1) return yield* Effect.fail(busy)
      return yield* abort
    }))))
    expect(error).toBe("cancel")
    expect(calls).toBe(2)
  }))

db("reusing the same write effect starts with a fresh retry budget", (sql) =>
  Effect.gen(function*() {
    const writer = D.make(sql, { maxAttempts: 2, maxDelayMs: 1 })
    let calls = 0
    const write = writer.write(Effect.gen(function*() {
      if (++calls % 2 === 1) return yield* Effect.fail(busy)
      return calls
    }))
    expect(yield* timed(write)).toBe(2)
    expect(yield* timed(write)).toBe(4)
  }))

db(
  "a suspended retry can be interrupted without leaving rows or holding the connection",
  (sql) =>
    Effect.gen(function*() {
      yield* table(sql)
      const writer = D.make(sql, { maxAttempts: 4 })
      const task = writer.write(insert(sql, 1).pipe(Effect.andThen(Effect.fail(busy))))
      const fiber = yield* Effect.forkChild(task, { startImmediately: true })
      yield* Effect.yieldNow
      yield* Fiber.interrupt(fiber)
      yield* writer.write(insert(sql, 2))
      expect(yield* values(sql)).toEqual([2])
    })
)

db("a bulk insert reports the full direct change count", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    expect(yield* w.write(sql`INSERT INTO items(n) VALUES(1),(3),(4)`.raw.pipe(Effect.flatMap(D.affectedRows)))).toBe(3)
  }))

db("an ignored duplicate reports zero even after a successful insert", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* insert(sql, 1)
    expect(yield* w.write(sql`INSERT OR IGNORE INTO items(n) VALUES(1)`.raw.pipe(Effect.flatMap(D.affectedRows)))).toBe(
      0
    )
  }))

db("a mixed conflict batch counts only rows actually inserted", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* insert(sql, 1)
    const raw = yield* w.write(sql`INSERT OR IGNORE INTO items(n) VALUES(1),(2),(3),(2)`.raw)
    expect(yield* D.affectedRows(raw)).toBe(2)
    expect(yield* values(sql)).toEqual([1, 2, 3])
  }))

db("a conditional update returns zero to a stale writer", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* insert(sql, 1)
    const swap = w.write(sql`UPDATE items SET v=v+1 WHERE n=1 AND v=0`.raw.pipe(Effect.flatMap(D.affectedRows)))
    expect(yield* swap).toBe(1)
    expect(yield* swap).toBe(0)
  }))

db("a bulk update counts matches rather than the table size", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* sql`INSERT INTO items(n) VALUES(1),(2),(3)`
    const raw = yield* w.write(sql`UPDATE items SET v=3 WHERE n>1`.raw)
    expect(yield* D.affectedRows(raw)).toBe(2)
  }))

db("the update half of an upsert returns one affected row", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* insert(sql, 1)
    const raw = yield* w.write(sql`INSERT INTO items VALUES(1,4) ON CONFLICT(n) DO UPDATE SET v=excluded.v`.raw)
    expect(yield* D.affectedRows(raw)).toBe(1)
    expect(yield* sql`SELECT v FROM items`).toEqual([{ v: 4 }])
  }))

db("rows written by a trigger are excluded from the direct count", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* sql`CREATE TRIGGER clone AFTER INSERT ON items WHEN new.n=1 BEGIN INSERT INTO items(n) VALUES(2); END`
    const raw = yield* w.write(insert(sql, 1).raw)
    expect(yield* D.affectedRows(raw)).toBe(1)
    expect(yield* values(sql)).toEqual([1, 2])
  }))

db("a transaction failure also rolls back trigger side effects", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    yield* sql`CREATE TABLE audit(n INTEGER)`
    yield* sql`CREATE TRIGGER log AFTER INSERT ON items BEGIN INSERT INTO audit VALUES(new.n); END`
    yield* Effect.flip(w.write(insert(sql, 4).pipe(Effect.andThen(abort))))
    expect(yield* sql`SELECT * FROM audit`).toEqual([])
  }))

db("a raw result keeps its own count after a later write on the same client", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    const raw = yield* w.write(sql`INSERT INTO items(n) VALUES(1),(2)`.raw)
    yield* w.write(insert(sql, 3))
    expect(yield* D.affectedRows(raw)).toBe(2)
  }))

db("unsupported driver metadata aborts the write that needed a count", (sql, w) =>
  Effect.gen(function*() {
    yield* table(sql)
    const error = yield* Effect.flip(w.write(insert(sql, 1).pipe(Effect.andThen(D.affectedRows({})))))
    expect(error).toMatchObject({ code: "unsupported" })
    expect(yield* values(sql)).toEqual([])
  }))

db("a disabled writer never starts the caller's SQL effect", (sql) =>
  Effect.gen(function*() {
    yield* table(sql)
    const failed = yield* Effect.flip(D.makeNoop().write(insert(sql, 1)))
    expect(failed).toMatchObject({ code: "unsupported" })
    expect(yield* values(sql)).toEqual([])
  }))
