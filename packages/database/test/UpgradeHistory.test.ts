import { expect } from "@effect/vitest"
import { Effect, Exit } from "effect"
import * as M from "../src/Migrations.ts"
import { block, db, history, ids, plan } from "./SqlFixture.ts"

db("an empty bootstrap reserves no id, including zero", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    expect(yield* ids(sql)).toEqual([])
    expect(yield* M.run([plan(0)])).toEqual([[0, "store_step"]])
  }))

db("a previously applied zero accepts the first nonzero upgrade", (sql) =>
  Effect.gen(function*() {
    yield* M.run([plan(0)])
    expect(yield* M.run([plan(0, 1)])).toEqual([[1, "store_step"]])
    expect(yield* ids(sql)).toEqual([0, 1])
  }))

db("an upgrade may omit retired migration definitions", (sql) =>
  Effect.gen(function*() {
    yield* M.run([plan(0, 3, 17)])
    expect(yield* M.run([plan(24)])).toEqual([[24, "store_step"]])
    expect(yield* ids(sql)).toEqual([0, 3, 17, 24])
  }))

db("reinstalling a subset leaves the higher package's history intact", (sql) =>
  Effect.gen(function*() {
    const upper = block({ "1_late": Effect.void }, M.idBlock, "late")
    yield* M.run([plan(1), upper])
    expect(yield* M.run([plan(1)])).toEqual([])
    expect(yield* ids(sql)).toEqual([1, 1001])
  }))

db("low ids remain legal above the maximum even if the original run was sparse", (sql) =>
  Effect.gen(function*() {
    yield* M.run([plan(1, 8)])
    expect(yield* M.run([plan(14, 1, 9)])).toEqual([[9, "store_step"], [14, "store_step"]])
    expect(yield* ids(sql)).toEqual([1, 8, 9, 14])
  }))

db("a missing zero cannot be inserted behind a positive history", (sql) =>
  Effect.gen(function*() {
    yield* M.run([plan(1)])
    const error = yield* Effect.flip(M.loader([plan(0, 1)]))
    expect(error).toMatchObject({ kind: "BadState", message: expect.stringContaining("0_store_step") })
    expect(yield* ids(sql)).toEqual([1])
  }))

db("a backfill in an existing package blocks otherwise eligible upgrades", (sql) =>
  Effect.gen(function*() {
    yield* M.run([plan(0, 3)])
    const exit = yield* Effect.exit(M.run([plan(1, 4)]))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(yield* ids(sql)).toEqual([0, 3])
  }))

db("a skip diagnostic identifies the lowest gap and the global high-water mark", () =>
  Effect.gen(function*() {
    yield* M.run([plan(9, 12)])
    const error = yield* Effect.flip(M.loader([plan(8, 2, 9, 20)]))
    expect(error.message).toMatch(/2_store_step.*already applied migration id 12/)
  }))

db("a corrected plan can resume immediately after rejecting a backfill", (sql) =>
  Effect.gen(function*() {
    yield* M.run([plan(4)])
    expect(Exit.isFailure(yield* Effect.exit(M.run([plan(3, 7)])))).toBe(true)
    expect(yield* M.run([plan(7)])).toEqual([[7, "store_step"]])
    expect(yield* ids(sql)).toEqual([4, 7])
  }))

db("the highest committed id survives an empty intermediate deployment", () =>
  Effect.gen(function*() {
    yield* M.run([plan(50)])
    yield* M.run([])
    expect(yield* Effect.flip(M.loader([plan(2)]))).toMatchObject({ kind: "BadState" })
  }))

db("loader includes applied definitions so a custom migrator can inspect history", () =>
  Effect.gen(function*() {
    yield* M.run([plan(1, 2)])
    const resolved = yield* M.loader([plan(4, 1, 2)])
    expect(resolved.map(([id, name]) => [id, name])).toEqual([[1, "store_step"], [2, "store_step"], [4, "store_step"]])
  }))

db("resolving a positive migration does not execute its body", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    let count = 0
    const resolved = yield* M.loader([block({
      "7_ready": Effect.sync(() => {
        count++
      })
    })])
    expect(count).toBe(0)
    expect(yield* ids(sql)).toEqual([])
    const entry = resolved[0]
    if (!entry) throw new Error("migration missing")
    const body = yield* entry[2]
    expect(count).toBe(0)
    expect(body).toBeDefined()
  }))

db("a custom loader bootstraps zero and leaves positive work pending", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    const sets = [plan(0, 7)]
    yield* sql.withTransaction(M.loader(sets))
    expect(yield* ids(sql)).toEqual([0])
    expect(yield* M.run(sets)).toEqual([[7, "store_step"]])
  }))

db("loading the same plan twice invokes zero exactly once", () =>
  Effect.gen(function*() {
    yield* M.run([])
    let calls = 0
    const load = M.loader([block({
      "000_init": Effect.sync(() => {
        calls++
      })
    })])
    yield* load
    yield* load
    expect(calls).toBe(1)
  }))

db("a rolled-back loader does not remember applying zero", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    const load = M.loader([plan(0)])
    expect(yield* Effect.flip(sql.withTransaction(load.pipe(Effect.andThen(Effect.fail("abort")))))).toBe("abort")
    expect(yield* ids(sql)).toEqual([])
    yield* load
    expect(yield* ids(sql)).toEqual([0])
  }))

db("a nonzero offset turns local zero into a normal pending migration", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    const set = block({ "0_init": Effect.void }, 200, "jobs")
    yield* M.loader([set])
    expect(yield* ids(sql)).toEqual([])
    expect(yield* M.run([set])).toEqual([[200, "jobs_init"]])
  }))

db("sorts interleaved blocks by global id including unpadded numeric keys", () =>
  Effect.gen(function*() {
    const set = block({ "10_a": Effect.void, "2_b": Effect.void })
    const mid = block({ "1_c": Effect.void }, 5, "jobs")
    expect(yield* M.run([mid, set])).toEqual([[2, "store_b"], [6, "jobs_c"], [10, "store_a"]])
  }))

db("preserves underscores and decimal fragments in a name", (sql) =>
  Effect.gen(function*() {
    yield* M.run([block({ "00042_v2_03__indexes": Effect.void })])
    expect(yield* history(sql)).toEqual([{ migration_id: 42, name: "store_v2_03__indexes" }])
  }))

db(
  "quotes and Unicode in both name components survive recording zero and a successor",
  (sql) =>
    Effect.gen(function*() {
      yield* M.run([block({ "00_à'b": Effect.void, "01_表": Effect.void }, 0, "m'π")])
      expect((yield* history(sql)).map((r) => r.name)).toEqual(["m'π_à'b", "m'π_表"])
    })
)

db("the same display name at two ids does not shadow the second migration", (sql) =>
  Effect.gen(function*() {
    const names = yield* M.run([block({ "1_b_c": Effect.void }, 0, "a"), block({ "1_c": Effect.void }, 1, "a_b")])
    expect(names).toEqual([[1, "a_b_c"], [2, "a_b_c"]])
    expect(yield* ids(sql)).toEqual([1, 2])
  }))

db("normalizes leading zeros when detecting aliases within one package", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(M.loader([block({ "7_old": Effect.void, "0007_new": Effect.void })]))
    expect(error.message).toContain("Migration id 7 claimed by both store and store")
  }))

db("collision at the boundary names both the overflowing and receiving package", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(M.loader([plan(M.idBlock), block({ "0_next": Effect.void }, M.idBlock, "next")]))
    expect(error.message).toContain("1000 claimed by both store and next")
  }))

db("a bad key in a later set prevents even the eager zero callback", () =>
  Effect.gen(function*() {
    let ran = false
    const sets = [
      block({
        "0_first": Effect.sync(() => {
          ran = true
        })
      }),
      block({ "1_": Effect.void }, 7, "later")
    ]
    expect((yield* Effect.flip(M.loader(sets))).message).toContain("later")
    expect(ran).toBe(false)
  }))

db("duplicate empty blocks cannot silently release their namespace", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(M.loader([block({}), block({ "1_body": Effect.void }, 1)]))
    expect(error.message).toContain("Duplicate migration namespace: store")
  }))

db("an empty package still reserves its offset", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(M.loader([block({}, 8), block({}, 8, "peer")]))
    expect(error.message).toContain("offset 8 for namespace peer")
  }))

db("the loader ignores inherited migration definitions", () =>
  Effect.gen(function*() {
    const record = Object.assign(Object.create({ "1_old": Effect.die("inherited") }) as M.MigrationSet["migrations"], {
      "2_live": Effect.void
    })
    expect(yield* M.run([block(record)])).toEqual([[2, "store_live"]])
  }))

db("a decimal exponent is not a valid migration id", () =>
  Effect.gen(function*() {
    const error = yield* Effect.flip(M.loader([block({ "1e3_wrong": Effect.void })]))
    expect(error.message).toContain("Malformed migration key")
  }))

db(
  "renaming an applied entry does not replay its body or rewrite its historical name",
  (sql) =>
    Effect.gen(function*() {
      yield* M.run([plan(3)])
      const result = yield* M.run([block({ "3_renamed": Effect.die("replayed"), "4_new": Effect.void })])
      expect(result).toEqual([[4, "store_new"]])
      expect((yield* history(sql))[0]?.name).toBe("store_step")
    })
)

db("a failed upgrade retains earlier committed rows while undoing new writes", (sql) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE notes (n INTEGER)`
    yield* M.run([block({ "1_seed": Effect.asVoid(sql`INSERT INTO notes VALUES(1)`) })])
    const bad = block({ "2_change": Effect.asVoid(sql`UPDATE notes SET n=7`), "3_abort": Effect.fail("abort") })
    expect(Exit.isFailure(yield* Effect.exit(M.run([bad])))).toBe(true)
    expect(yield* sql`SELECT n FROM notes`).toEqual([{ n: 1 }])
    expect(yield* ids(sql)).toEqual([1])
  }))

db("a successful nested migration is undone by an enclosing write failure", (sql, w) =>
  Effect.gen(function*() {
    yield* M.run([])
    const failure = yield* Effect.flip(w.write(M.run([plan(0, 1)]).pipe(Effect.andThen(Effect.fail("undo")))))
    expect(failure).toBe("undo")
    expect(yield* ids(sql)).toEqual([])
  }))

db("a caught migration failure rolls back its own savepoint only", (sql, w) =>
  Effect.gen(function*() {
    yield* M.run([])
    yield* w.write(Effect.gen(function*() {
      yield* sql`CREATE TABLE parent(n INTEGER)`
      const bad = block({ "0_write": Effect.asVoid(sql`INSERT INTO parent VALUES(1)`), "1_stop": Effect.fail("stop") })
      expect(Exit.isFailure(yield* Effect.exit(M.run([bad])))).toBe(true)
      yield* sql`INSERT INTO parent VALUES(2)`
    }))
    expect(yield* sql`SELECT * FROM parent`).toEqual([{ n: 2 }])
    expect(yield* ids(sql)).toEqual([])
  }))

db("a failed index creation is recoverable under the same migration id", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    yield* sql`CREATE TABLE records (n INTEGER)`
    const bad = block({ "1_add_index": Effect.asVoid(sql`CREATE INDEX by_n ON records(old_column)`) })
    expect(Exit.isFailure(yield* Effect.exit(M.run([bad])))).toBe(true)
    expect(yield* ids(sql)).toEqual([])
    const set = block({ "1_add_index": Effect.asVoid(sql`CREATE INDEX by_n ON records(n)`) })
    expect(yield* M.run([set])).toEqual([[1, "store_add_index"]])
    expect(yield* sql`SELECT name FROM sqlite_schema WHERE name='by_n'`).toHaveLength(1)
  }))

db("a dependent package can consume data from an earlier block in one transaction", (sql) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE counters(n INTEGER)`
    const init = block({ "0_seed": Effect.asVoid(sql`INSERT INTO counters VALUES(3)`) })
    const derive = block({ "1_double": Effect.asVoid(sql`UPDATE counters SET n=n*2`) }, 100, "derived")
    yield* M.run([derive, init])
    expect(yield* sql`SELECT n FROM counters`).toEqual([{ n: 6 }])
  }))

db("rebuilding a migration layer runs only newly supplied bodies", (sql) =>
  Effect.gen(function*() {
    yield* Effect.void.pipe(Effect.provide(M.layer([plan(0, 2)])))
    yield* Effect.void.pipe(Effect.provide(M.layer([block({ "0_init": Effect.die("replay"), "5_new": Effect.void })])))
    expect(yield* ids(sql)).toEqual([0, 2, 5])
  }))

db("layer initialization failure prevents the dependent operation", () =>
  Effect.gen(function*() {
    let started = false
    const invalid = M.layer([block({ "oops": Effect.void })])
    const result = yield* Effect.exit(
      Effect.sync(() => {
        started = true
      }).pipe(Effect.provide(invalid))
    )
    expect(Exit.isFailure(result)).toBe(true)
    expect(started).toBe(false)
  }))
