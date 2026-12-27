import { Effect } from "effect"
import { bench } from "vitest"
import { ArtifactStore as Store, CombinedArtifacts as Combined } from "../src/index.ts"
import { cache } from "./ArtifactHost.ts"
import { bytes, sha256, withCrypto } from "./Crypto.ts"

const options = { time: 200, warmupTime: 60, warmupIterations: 3, throws: true }
const data = new Uint8Array(65536).fill(42)
const key = sha256(data)
const ids = Array.from({ length: 256 }, (_, i) => "artifact-" + i)
const repeated = Array.from({ length: 1024 }, (_, i) => ids[i % ids.length]!)
const memory = Store.makeMemory()
const combined = Combined.make({ local: memory, remote: Store.makeNoop() })
const host = cache()
host.objects.set(key, data)
const remote = await Effect.runPromise(host.store)
await Effect.runPromise(withCrypto(memory.put(data)))

bench("warm combined hit copying a 64 KiB local artifact", async () => {
  const result = await Effect.runPromise(withCrypto(combined.get(key)))
  if (result.length !== data.length) throw new Error("short read")
}, options)

bench("cold combined read filling an empty memory tier over the in-process HTTP client", async () => {
  host.calls.length = 0
  const local = Store.makeMemory()
  const reader = Combined.make({ local, remote })
  await Effect.runPromise(withCrypto(reader.get(key)))
  if (host.methods().length !== 1) throw new Error("unexpected request count")
}, options)

bench("memory batch filtering 1024 requests with 256 unique misses", async () => {
  const misses = await Effect.runPromise(memory.findMissing(repeated))
  if (misses.length !== ids.length) throw new Error("partial batch")
}, options)

bench("in-process HTTP batch encoding and decoding 256 misses", async () => {
  host.calls.length = 0
  const misses = await Effect.runPromise(remote.findMissing(repeated))
  if (misses.length !== ids.length || host.methods().length !== 1) throw new Error("partial batch")
}, options)

bench("combined batch of 256 repeated hits with no remote round trip", async () => {
  const misses = await Effect.runPromise(combined.findMissing(Array<string>(256).fill(key)))
  if (misses.length !== 0) throw new Error("unexpected misses")
}, options)

const records = Array.from({ length: 16 }, (_, i) => bytes(JSON.stringify({ index: i, value: "a".repeat(512) })))
bench("publish 16 distinct records through both memory tiers and confirm", async () => {
  const shared = Store.makeMemory()
  const publisher = Combined.make({ local: Store.makeMemory(), remote: shared })
  await Effect.runPromise(withCrypto(Effect.gen(function*() {
    const published = yield* Effect.forEach(records, (input) => publisher.put(input))
    if ((yield* shared.findMissing(published)).length !== 0) throw new Error("unconfirmed publication")
  })))
}, options)
