import { Effect, Option } from "effect"
import { bench } from "vitest"
import { AttemptStore, RunStore } from "../src/index.ts"
import * as TestRunStore from "../src/test/TestRunStore.ts"

const owner = { hostId: "bench", pid: 1, nonce: "owner" }
const pending = { status: "pending", owner: null, heartbeatAtMs: null } as const
const row = { runId: "r", stepKeyDigest: "step", attempt: 0, state: "running", startedAtMs: 1, meta: {} }
const checkpoint = "x".repeat(16384)
const options = { time: 200, warmupTime: 60, warmupIterations: 3, throws: true }
const requireResult = (result: { readonly _tag: string }, expected: string) => {
  if (result._tag !== expected) throw new Error("Expected " + expected + " but received " + result._tag)
}

// Include opening, migrating and closing one isolated in-memory database per batch.
// Every iteration starts with the same cardinality even for append-heavy workloads.
const batch = <E>(work: (runs: RunStore.Service, attempts: AttemptStore.Service) => Effect.Effect<void, E>) => () =>
  Effect.runPromise(
    Effect.gen(function*() {
      const runs = yield* RunStore.RunStore
      const attempts = yield* AttemptStore.AttemptStore
      yield* runs.create("r", "{}")
      requireResult(yield* runs.claimAndOwn("r", pending, owner, 1), "Activated")
      yield* work(runs, attempts)
    }).pipe(Effect.provide(TestRunStore.layer), Effect.scoped)
  )

bench(
  "cold SQLite batch of 32 lease renewals",
  batch((runs) =>
    Effect.gen(function*() {
      for (let time = 2; time <= 33; time++) requireResult(yield* runs.heartbeat("r", owner, time), "Updated")
      if ((yield* runs.get("r")).heartbeatAtMs !== 33) throw new Error("Lost lease update")
    })
  ),
  options
)

bench(
  "cold SQLite batch of 32 guarded run checkpoint writes",
  batch((runs) =>
    Effect.gen(function*() {
      for (let page = 1; page <= 32; page++) {
        requireResult(
          yield* runs.transitionOwned("r", owner, "running", JSON.stringify({ page }), { cancelRequested: "absent" }),
          "Transitioned"
        )
      }
    })
  ),
  options
)

bench(
  "cold SQLite batch of 16 two-phase admissions and completions",
  batch((runs) =>
    Effect.gen(function*() {
      for (let i = 0; i < 16; i++) {
        const id = "job-" + i
        yield* runs.create(id, "{}")
        requireResult(yield* runs.claim(id, pending, owner, i), "Claimed")
        requireResult(yield* runs.activate(id, owner, i, pending), "Activated")
        requireResult(yield* runs.transitionOwned(id, owner, "completed"), "Transitioned")
      }
    })
  ),
  options
)

bench(
  "cold SQLite batch of 32 identical retries with a 16 KiB checkpoint",
  batch((_, attempts) =>
    Effect.gen(function*() {
      const attempt = { ...row, checkpoint }
      requireResult(yield* attempts.put(attempt, owner), "Inserted")
      for (let i = 0; i < 32; i++) requireResult(yield* attempts.put(attempt, owner), "ExistingSame")
    })
  ),
  options
)

bench(
  "cold SQLite batch of 32 decoded 16 KiB attempt reads",
  batch((_, attempts) =>
    Effect.gen(function*() {
      requireResult(yield* attempts.put({ ...row, checkpoint }, owner), "Inserted")
      for (let i = 0; i < 32; i++) {
        if (Option.getOrThrow(yield* attempts.get(row)).checkpoint !== checkpoint) {
          throw new Error("Checkpoint mismatch")
        }
      }
    })
  ),
  options
)

bench(
  "cold SQLite batch of 16 attempt lifecycles with checkpoint and settlement",
  batch((_, attempts) =>
    Effect.gen(function*() {
      for (let attempt = 0; attempt < 16; attempt++) {
        const entry = { ...row, attempt }
        requireResult(yield* attempts.put(entry, owner), "Inserted")
        requireResult(yield* attempts.heartbeat("r", "step", attempt, owner, 10, { attempt }), "Updated")
        requireResult(
          yield* attempts.finish({ ...entry, state: "done", finishedAtMs: 20, outcome: { attempt } }, owner),
          "Finished"
        )
      }
    })
  ),
  options
)
