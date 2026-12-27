import { Effect } from "effect"
import { bench } from "vitest"
import * as Reconciliation from "../src/Reconciliation.ts"
import * as Selection from "../src/Selection.ts"
import * as Store from "../src/SelectionStore.ts"
import * as TestStores from "../src/test/TestStores.ts"
import { close, owe, stub } from "./ReviewDebtJournal.ts"
import { beliefs, input, rule, sink } from "./ReviewFixtures.ts"

const names = Array.from({ length: 64 }, (_, i) => "job-" + i)
const edges = names.map((affects, i) => rule({ affects, scope: "p" + i + "/**", confidence: i / names.length }))
const snapshot = beliefs(...edges)
const changed = names.map((_, i) => "p" + i + "/lib/a.ts")
const config = input({ changed, beliefs: snapshot, sinks: names.map((n) => sink(n)), present: names })
const propose = input({ ...config, sinks: [], present: [] })
const heuristic = Selection.makeHeuristic()
const files = Array.from({ length: 256 }, (_, i) => "p" + (i % 64) + "/a" + i + ".ts")
const deviation = {
  nodeId: "review",
  keyDigest: "k",
  attempt: 1,
  diffIdentity: "d",
  paths: changed,
  declaredBy: Object.fromEntries(changed.map((p, i) => [p, names[i]!])),
  alsoDeviatedBy: []
}
const reconciler = Reconciliation.makeDefault()
const card = {
  settlements: names.map((nodeId) => ({ nodeId, outcome: "deferred" })),
  deferrals: names.map((nodeId) => ({ nodeId, likelihood: 0.15 })),
  proposals: [],
  cadence: "daily"
}
const journal = stub(Array.from({ length: 1024 }, (_, i) => i < 512 ? owe(i, "a" + i) : close(i, "a" + (i - 512))))
bench("decide 64 candidate sinks", () => {
  Effect.runSync(heuristic.select(config))
})
bench("propose 64 missing flows", () => {
  Effect.runSync(heuristic.select(propose))
})
bench("explain risk across 64 changed packages", () => {
  Selection.risk(config)
})
bench("filter 256 workspace paths", () => {
  Selection.proposeReadSet({ beliefs: snapshot, flow: names[0]!, paths: files })
})
bench("render a report with 64 deferrals", () => {
  Selection.card(card)
})
bench("resolve 64 declared writers", () => {
  Effect.runSync(reconciler.onDeviation(deviation))
})
bench("fold 1024 paged deferrals and repayments", () => {
  journal.requests.length = 0
  Effect.runSync(journal.query())
})
const cycle = (train: boolean) =>
  Effect.gen(function*() {
    const store = yield* Store.make
    yield* store.upsert(edges)
    if (train) yield* store.train(edges.map(({ scope, affects }) => ({ scope, affects, outcome: "hit" })))
    const result = yield* store.snapshot()
    if (result.edges.length !== edges.length) throw new Error("missing selected edge")
  }).pipe(Effect.provide(TestStores.database))
bench("open SQLite, write and snapshot 64 edges", async () => {
  await Effect.runPromise(cycle(false))
})
bench("open SQLite, write, train and snapshot 64 edges", async () => {
  await Effect.runPromise(cycle(true))
})
