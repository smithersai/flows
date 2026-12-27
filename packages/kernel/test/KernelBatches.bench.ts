import { Effect } from "effect"
import { bench } from "vitest"
import * as Sets from "../src/CapabilitySet.ts"
import * as Events from "../src/GrantEvent.ts"
import { envelopeSignature } from "../src/GrantStore.ts"
import * as Host from "../src/test/TestHost.ts"
import { ask, make, pattern, read } from "./DecisionFixtures.ts"

const settings = { time: 200, warmupTime: 60, warmupIterations: 3, throws: true }
const capabilities = Array.from({ length: 64 }, (_, i) => read(String(i).padStart(2, "0")))
const patterns = capabilities.map(pattern)
const repeated = [...patterns, ...patterns, ...patterns, ...patterns].reverse()
const event = new Events.EnvelopeGrant({
  eventType: "flows.kernel.grant.envelope.v1",
  runId: "job",
  scope: "run",
  planDigest: "plan",
  patterns
})
const encoded = Events.encode(event)
if (encoded._tag === "Failure") throw new Error("could not build fixture")
const payload = JSON.parse(JSON.stringify(encoded.success)) as unknown
const left = Sets.fromPatterns(patterns.slice(0, 48))
const right = Sets.fromPatterns(patterns.slice(16))
const both = Sets.intersect(left, right)

bench("canonical envelope identity for 256 entries with 64 distinct resources", () => {
  if (!envelopeSignature("plan", "run", repeated).includes("plan")) throw new Error("incomplete identity")
}, settings)

bench("decode a 64-predicate journal record", () => {
  const decoded = Events.decode(payload)
  if (decoded._tag === "Failure") throw new Error("decode failed")
}, settings)

bench("encode a 64-predicate journal record", () => {
  if (Events.encode(event)._tag === "Failure") throw new Error("encode failed")
}, settings)

bench("normalize and intersect two overlapping 48-entry groups", () => {
  if (Sets.intersect(left, right).groups.length !== 2) throw new Error("unexpected group count")
}, settings)

bench("evaluate 64 requests against two prebuilt groups", () => {
  let matches = 0
  for (const capability of capabilities) if (Sets.allows(both, capability)) matches++
  if (matches !== 32) throw new Error("unexpected intersection")
}, settings)

bench("construct a pre-approved store and serve 64 matching checks", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const store = yield* make({ attended: false, envelope: { planDigest: "plan", patterns } })
      for (const cap of capabilities) yield* store.check(cap)
    }))
  ), settings)

bench("allocate and settle 16 attended requests with one envelope", () =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const store = yield* make()
      for (const cap of capabilities.slice(0, 16)) yield* ask(store, cap)
      yield* store.grantEnvelope({ planDigest: "plan", patterns: patterns.slice(0, 16) })
      if ((yield* store.list).length !== 0) throw new Error("unresolved requests")
    }))
  ), settings)

const files = Object.fromEntries(Array.from({ length: 512 }, (_, i) => ["/work/" + Math.floor(i / 8) + "/" + i, "v"]))
const mount = Host.makeMemoryFs(files)
bench("list 64 immediate directories in a 512-file memory mount", async () => {
  if ((await mount.readdir("/work")).length !== 64) throw new Error("unexpected listing")
}, settings)
