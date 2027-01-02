import { expect } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Metric } from "effect"
import { TestClock } from "effect/testing"
import * as SQL from "effect/unstable/sql/SqlError"
import * as DatabaseMetrics from "../src/DatabaseMetrics.ts"
import * as M from "../src/Migrations.ts"
import { block, db, history } from "./SqlFixture.ts"

const busy = new SQL.SqlError({ reason: new SQL.UnknownError({ cause: { code: "SQLITE_BUSY_SNAPSHOT" } }) })

db("migration retries report only their own commits after a peer runs", (sql) =>
  Effect.gen(function*() {
    yield* M.run([])
    yield* sql`CREATE TABLE changeset(id INTEGER PRIMARY KEY, owner TEXT NOT NULL)`
    const rows = sql`SELECT id, owner FROM changeset ORDER BY id`
    const ids = [0, 2, 10, 1000]

    // Each first attempt fails after writing one of four rows. During backoff a
    // second run commits any subset of the same ids under its own names.
    for (const cut of ids) {
      for (let mask = 0; mask < 2 ** ids.length; mask++) {
        const peer = ids.filter((_, i) => mask & (1 << i))
        const label = JSON.stringify({ cut, peer })
        yield* sql`DELETE FROM ${sql(M.table)}`
        yield* sql`DELETE FROM changeset`
        const conflict = yield* Deferred.make<void>()
        const calls: number[] = []
        const plan = (owner: "local" | "peer", steps: readonly number[]) => {
          const apply = (id: number) =>
            Effect.gen(function*() {
              yield* sql`INSERT INTO changeset VALUES(${id}, ${owner})`
              if (owner === "peer") return
              calls.push(id)
              // Only the first visit to the cut completes the Deferred.
              if (id === cut && (yield* Deferred.succeed(conflict, undefined))) yield* Effect.fail(busy)
            })
          return block(Object.fromEntries(steps.map((id) => [`${id}_step${id}`, apply(id)])), 0, owner)
        }

        const local = yield* M.run([plan("local", ids)]).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(conflict)
        // These reads acquire the same connection after rollback. The clock
        // stays frozen until the other transaction has committed.
        expect(yield* history(sql), label).toEqual([])
        expect(yield* rows, label).toEqual([])
        expect(yield* M.run([plan("peer", peer)]), label).toEqual(peer.map((id) => [id, `peer_step${id}`]))
        yield* TestClock.adjust("1 second")

        // The peer can be extended exactly when its sequence is a prefix.
        // This model needs neither a high-water calculation nor a zero rule.
        const prefix = peer.every((id, i) => id === ids[i])
        const remaining = prefix ? ids.slice(peer.length) : []
        if (prefix) {
          expect(yield* Fiber.join(local), label).toEqual(remaining.map((id) => [id, `local_step${id}`]))
        } else {
          expect(yield* Effect.flip(Fiber.join(local)), label).toMatchObject({ kind: "BadState" })
        }
        expect(calls, label).toEqual([...ids.slice(0, ids.indexOf(cut) + 1), ...remaining])
        const committed = [
          ...peer.map((id) => ({ id, owner: "peer" })),
          ...remaining.map((id) => ({ id, owner: "local" }))
        ]
        expect(yield* rows, label).toEqual(committed)
        expect(yield* history(sql), label).toEqual(
          committed.map(({ id, owner }) => ({ migration_id: id, name: `${owner}_step${id}` }))
        )
      }
    }
  }))

db(
  "migration exhaustion rolls back DDL and a fresh run can commit on its last attempt",
  (sql) =>
    Effect.gen(function*() {
      const retries = Effect.map(Metric.value(DatabaseMetrics.writeRetries), (state) => state.count)
      let attempts = 0
      let conflicts = 10
      const upgrade = M.run([block({
        "0_create": Effect.asVoid(sql`CREATE TABLE invoices(attempt INTEGER)`),
        "1_fill": Effect.gen(function*() {
          attempts++
          yield* sql`INSERT INTO invoices VALUES(${attempts})`
          if (attempts <= conflicts) yield* Effect.fail(busy)
        })
      })])

      // Migrations share the default ten-attempt budget. Advance beyond all
      // nine capped delays even at maximum jitter.
      const run = Effect.gen(function*() {
        const before = yield* retries
        const fiber = yield* upgrade.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("2 minutes")
        const result = yield* Fiber.await(fiber)
        expect(attempts).toBe(10)
        expect((yield* retries) - before).toBe(9)
        return yield* result
      })

      const failure = yield* Effect.flip(run)
      expect(failure).toBeInstanceOf(SQL.SqlError)
      expect(failure).toMatchObject({ reason: { cause: { kind: "Failed", cause: busy } } })
      expect(yield* history(sql)).toEqual([])
      expect(yield* sql`SELECT name FROM sqlite_schema WHERE name='invoices'`).toEqual([])

      attempts = 0
      conflicts = 9
      expect(yield* run).toEqual([[0, "store_create"], [1, "store_fill"]])
      expect(yield* sql`SELECT attempt FROM invoices`).toEqual([{ attempt: 10 }])
      expect(yield* history(sql)).toEqual([
        { migration_id: 0, name: "store_create" },
        { migration_id: 1, name: "store_fill" }
      ])
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()))
)

db(
  "interrupting a replay restores the earlier schema and leaves the upgrade reusable",
  (sql) =>
    Effect.gen(function*() {
      yield* M.run([block({
        "0_seed": Effect.asVoid(sql`CREATE TABLE items AS SELECT 7 AS price`)
      })])
      const updated = yield* Deferred.make<void>()
      let attempts = 0
      const upgrade = block({
        "1_extend": Effect.asVoid(sql`ALTER TABLE items ADD COLUMN total INTEGER`),
        "2_backfill": Effect.gen(function*() {
          yield* sql`UPDATE items SET total = price * 2`
          attempts++
          if (attempts === 1) yield* Effect.fail(busy)
          if (attempts === 2) {
            yield* Deferred.succeed(updated, undefined)
            yield* Effect.never
          }
        })
      })

      const fiber = yield* M.run([upgrade]).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("1 second")
      yield* Deferred.await(updated)
      yield* Fiber.interrupt(fiber)
      const outcome = yield* Fiber.await(fiber)
      expect(Exit.isFailure(outcome) && Cause.hasInterruptsOnly(outcome.cause)).toBe(true)
      expect(yield* history(sql)).toEqual([{ migration_id: 0, name: "store_seed" }])
      expect(yield* sql`SELECT * FROM items`).toEqual([{ price: 7 }])

      const rows = yield* sql`SELECT price, total FROM items`.pipe(Effect.provide(M.layer([upgrade])))
      expect(rows).toEqual([{ price: 7, total: 14 }])
      expect(attempts).toBe(3)
      expect(yield* history(sql)).toEqual([
        { migration_id: 0, name: "store_seed" },
        { migration_id: 1, name: "store_extend" },
        { migration_id: 2, name: "store_backfill" }
      ])
    })
)
