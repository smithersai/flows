import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { FastCheck as fc } from "effect/testing"
import * as D from "../src/DurableWriter.ts"
import * as Retry from "../src/internal/WriteRetry.ts"
import * as M from "../src/Migrations.ts"
import { block, db, history, ids, plan } from "./SqlFixture.ts"

const options = { seed: Number(process.env.FC_SEED ?? 1106489), numRuns: 48 }
const localIds = fc.uniqueArray(fc.integer({ min: 0, max: 5000 }), { minLength: 1, maxLength: 18 })
const ascending = (x: number, y: number) => x - y

db("a shuffled sparse upgrade reports exactly the sorted new suffix", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    for (const ns of fc.sample(localIds, options)) {
      yield* sql`DELETE FROM flows_migrations`
      const sorted = [...ns].sort(ascending)
      const cut = Math.floor(sorted.length / 2)
      yield* M.run([plan(...sorted.slice(0, cut))])
      const changed = yield* M.run([plan(...ns)])
      expect(changed.map(([id]) => id)).toEqual(sorted.slice(cut))
      expect(yield* ids(sql)).toEqual(sorted)
    }
  }))

db("padding each migration id does not change the logical history", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    for (const [ns, width] of fc.sample(fc.tuple(localIds, fc.integer({ min: 5, max: 20 })), options)) {
      yield* sql`DELETE FROM flows_migrations`
      const padded = block(Object.fromEntries(ns.map((n) => [`${String(n).padStart(width, "0")}_step`, Effect.void])))
      yield* M.run([padded])
      expect(yield* M.run([plan(...ns)])).toEqual([])
      expect(yield* ids(sql)).toEqual([...ns].sort(ascending))
    }
  }))

db("recorded names round-trip punctuation and Unicode exactly", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    const name = fc.array(fc.constantFrom("m", "_", "'", "💾", "表", " ", ".", "-", "1", "%", "ß"), {
      minLength: 1,
      maxLength: 20
    }).map((a) => a.join(""))
    for (const [ns, suffix] of fc.sample(fc.tuple(name, name), options)) {
      yield* sql`DELETE FROM flows_migrations`
      yield* M.run([block({ [`0_${suffix}`]: Effect.void, [`5_${suffix}`]: Effect.void }, 0, ns)])
      expect((yield* history(sql)).map((row) => row.name)).toEqual([ns + "_" + suffix, ns + "_" + suffix])
    }
  }))

db("offsetting a migration block translates every resolved id by the same amount", () =>
  Effect.gen(function*() {
    yield* M.run([])
    for (const [ns, delta] of fc.sample(fc.tuple(localIds, fc.integer({ min: 1, max: 1000000 })), options)) {
      const result = yield* M.loader([{ ...plan(...ns), idOffset: delta }])
      expect(result.map(([id]) => id)).toEqual(ns.map((n) => n + delta).sort(ascending))
    }
  }))

db("random program of nested updates agrees with a committed-sum model", (sql, w) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE balance(value INTEGER)`
    yield* sql`INSERT INTO balance VALUES(0)`
    const steps = fc.array(fc.tuple(fc.integer({ min: -50, max: 50 }), fc.boolean()), { minLength: 1, maxLength: 14 })
    for (const ops of fc.sample(steps, options)) {
      yield* w.write(Effect.gen(function*() {
        yield* sql`UPDATE balance SET value=0`
        for (const [delta, commit] of ops) {
          const attempt = w.write(Effect.gen(function*() {
            yield* sql`UPDATE balance SET value=value+${delta}`
            if (!commit) yield* Effect.fail("cancel")
          }))
          if (commit) yield* attempt
          else expect(yield* Effect.flip(attempt)).toBe("cancel")
        }
      }))
      const total = ops.reduce((sum, [delta, commit]) => commit ? sum + delta : sum, 0)
      expect(yield* sql`SELECT value FROM balance`).toEqual([{ value: total }])
    }
  }))

db("INSERT OR IGNORE counts new keys against a growing set", (sql, w) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE seen(n INTEGER PRIMARY KEY)`
    const model = new Set<number>()
    for (
      const batch of fc.sample(fc.array(fc.integer({ min: -100, max: 100 }), { minLength: 1, maxLength: 20 }), options)
    ) {
      const before = model.size
      for (const n of batch) model.add(n)
      const written = yield* w.write(
        sql`INSERT OR IGNORE INTO seen ${sql.insert(batch.map((n) => ({ n })))}`.raw.pipe(
          Effect.flatMap(D.affectedRows)
        )
      )
      expect(written).toBe(model.size - before)
    }
    expect((yield* sql<{ n: number }>`SELECT n FROM seen ORDER BY n`).map((row) => row.n)).toEqual(
      [...model].sort(ascending)
    )
  }))

it("invalid primary counts preserve a valid fallback over the full safe integer range", () => {
  fc.assert(
    fc.property(
      fc.oneof(fc.string(), fc.boolean(), fc.integer({ max: -1 }), fc.constant(null)),
      fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
      (changes, rowCount) => {
        expect(Effect.runSync(D.affectedRows({ changes, rowCount }))).toBe(rowCount)
      }
    ),
    options
  )
})

it("ordinary wrapping preserves structured lock and permanent SQLSTATE decisions", () => {
  fc.assert(
    fc.property(
      fc.array(fc.string(), { maxLength: 30 }),
      fc.constantFrom("23505", "40P01", "55P03", "SQLITE_BUSY_SNAPSHOT", "SQLITE_FULL"),
      (details, code) => {
        const failure = details.reduce<unknown>((cause, message) => ({ message, cause }), { code })
        expect(Retry.isRetryableWriteError(failure)).toBe(["40P01", "55P03", "SQLITE_BUSY_SNAPSHOT"].includes(code))
      }
    ),
    options
  )
})
