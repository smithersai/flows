import { expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import * as D from "../src/DurableWriter.ts"
import * as M from "../src/Migrations.ts"
import { block, db, ids, plan } from "./SqlFixture.ts"

const subsets = (n: number) =>
  Array.from({ length: 2 ** n }, (_, mask) => Array.from({ length: n }, (_, i) => i).filter((i) => mask & (1 << i)))

db("all pairs of 4-id histories and requests obey the global high-water rule", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    const states = subsets(4)
    for (const applied of states) {
      for (const request of states) {
        yield* sql`DELETE FROM flows_migrations`
        for (const id of applied) yield* sql`INSERT INTO flows_migrations(migration_id,name) VALUES(${id},'old')`
        const missing = request.filter((id) => !applied.includes(id))
        const legal = missing.every((id) => applied.every((old) => old < id))
        const outcome = yield* Effect.exit(M.run([plan(...request)]))
        expect(Exit.isSuccess(outcome), JSON.stringify({ applied, request })).toBe(legal)
        const expected = legal ? [...applied, ...missing] : applied
        expect(yield* ids(sql)).toEqual(expected)
        if (Exit.isSuccess(outcome)) expect(outcome.value.map(([id]) => id)).toEqual(missing)
      }
    }
  }))

db(
  "all package pairs at offsets 0..3 with local ids 0..3 resolve iff global ids and offsets are distinct",
  () =>
    Effect.gen(function*() {
      yield* M.run([])
      for (let a = 0; a <= 3; a++) {
        for (let b = 0; b <= 3; b++) {
          for (let i = 0; i <= 3; i++) {
            for (let j = 0; j <= 3; j++) {
              const left = block({ [`${i}_left`]: Effect.void }, a, "one")
              const right = block({ [`${j}_right`]: Effect.void }, b, "two")
              const result = yield* Effect.exit(M.loader([right, left]))
              const legal = a !== b && a + i !== b + j
              expect(Exit.isSuccess(result), JSON.stringify({ a, b, i, j })).toBe(legal)
              if (Exit.isSuccess(result)) {
                expect(result.value.map(([id]) => id)).toEqual([Math.min(a + i, b + j), Math.max(a + i, b + j)])
              }
            }
          }
        }
      }
    })
)

db("all permutations of four interdependent package blocks execute in numeric order", (sql) =>
  Effect.gen(function*() {
    const permutations = (ns: number[]): number[][] =>
      ns.length === 0 ? [[]] : ns.flatMap((n) => permutations(ns.filter((i) => i !== n)).map((tail) => [n, ...tail]))
    yield* M.run([])
    for (const order of permutations([0, 1, 2, 3])) {
      yield* sql`DELETE FROM flows_migrations`
      const trace: number[] = []
      const sets = order.map((n) =>
        block(
          {
            "0_build": Effect.sync(() => {
              trace.push(n)
            })
          },
          n * 10,
          "ns" + n
        )
      )
      yield* M.run(sets)
      expect(trace).toEqual([0, 1, 2, 3])
      expect(yield* M.run(sets)).toEqual([])
      expect(trace).toHaveLength(4)
    }
  }))

db(
  "at each failure cut in a four-step upgrade, both history and data roll back together",
  (sql) =>
    Effect.gen(function*() {
      yield* M.run([])
      yield* sql`CREATE TABLE writes(n INTEGER)`
      for (let cut = 0; cut <= 4; cut++) {
        const mutations = [0, 1, 2, 3].map((n) =>
          [
            `${n}_stage`,
            Effect.gen(function*() {
              yield* sql`INSERT INTO writes VALUES(${n})`
              if (n === cut) yield* Effect.fail("stop")
            })
          ] as const
        )
        const result = yield* Effect.exit(M.run([block(Object.fromEntries(mutations))]))
        expect(Exit.isSuccess(result)).toBe(cut === 4)
        const committed = cut === 4 ? [0, 1, 2, 3] : []
        expect(yield* ids(sql)).toEqual(committed)
        expect((yield* sql<{ n: number }>`SELECT n FROM writes ORDER BY n`).map((r) => r.n)).toEqual(committed)
      }
    })
)

db(
  "every commit mask for one parent and four sibling savepoints retains exactly its committed children",
  (sql, w) =>
    Effect.gen(function*() {
      yield* sql`CREATE TABLE changeset(n INTEGER)`
      for (const commits of subsets(5)) {
        yield* sql`DELETE FROM changeset`
        const write = w.write(Effect.gen(function*() {
          yield* sql`INSERT INTO changeset VALUES(0)`
          for (let n = 1; n < 5; n++) {
            const child = yield* Effect.exit(w.write(Effect.gen(function*() {
              yield* sql`INSERT INTO changeset VALUES(${n})`
              if (!commits.includes(n)) yield* Effect.fail("cancel child")
            })))
            expect(Exit.isSuccess(child)).toBe(commits.includes(n))
          }
          if (!commits.includes(0)) yield* Effect.fail("cancel parent")
        }))
        const result = yield* Effect.exit(write)
        expect(Exit.isSuccess(result)).toBe(commits.includes(0))
        const rows = yield* sql<{ n: number }>`SELECT n FROM changeset ORDER BY n`
        expect(rows.map((r) => r.n)).toEqual(commits.includes(0) ? commits : [])
      }
    })
)

db("all commit masks for four nested savepoints retain only the successful prefix", (sql, w) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE levels(n INTEGER)`
    for (const commit of subsets(4)) {
      yield* sql`DELETE FROM levels`
      const descend = (n: number): Effect.Effect<void, unknown> =>
        w.write(Effect.gen(function*() {
          yield* sql`INSERT INTO levels VALUES(${n})`
          if (n < 3) yield* Effect.exit(descend(n + 1))
          if (!commit.includes(n)) yield* Effect.fail("rollback")
        }))
      yield* Effect.exit(descend(0))
      const rows = yield* sql<{ n: number }>`SELECT n FROM levels ORDER BY n`
      expect(rows.map((r) => r.n)).toEqual(commit.filter((n, i) => n === i))
    }
  }))

it("count selection across all pairs of representative dialect field classes", () => {
  const fields = [undefined, null, -1, 0, 2, 1.25, Number.MAX_SAFE_INTEGER, 2 ** 53, Infinity, NaN, "1", true, {}, 1n]
  const allowed = new Set<unknown>([0, 2, Number.MAX_SAFE_INTEGER])
  for (const changes of fields) {
    for (const rowCount of fields) {
      const expected = [changes, rowCount].find((n) => allowed.has(n))
      const result = Effect.runSyncExit(D.affectedRows({ changes, rowCount }))
      if (expected === undefined) expect(Exit.isFailure(result)).toBe(true)
      else expect(Exit.isSuccess(result) && result.value).toBe(expected)
    }
  }
})
