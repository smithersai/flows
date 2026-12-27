import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { FastCheck as fc } from "effect/testing"
import { ArtifactStore as Store, CombinedArtifacts as Combined } from "../src/index.ts"
import { cache, inDirectory } from "./ArtifactHost.ts"
import { bytes, sha256, withCrypto } from "./Crypto.ts"
it.effect("exhaustive two-tier membership agrees with set union for every three-item placement", () =>
  withCrypto(Effect.gen(function*() {
    const inputs = [bytes("a"), bytes("b"), bytes("c")]
    const ids = inputs.map((input) => sha256(input))
    for (let placement = 0; placement < 64; placement++) {
      const local = Store.makeMemory()
      const remote = Store.makeMemory()
      const present = new Set<string>()
      for (const [index, input] of inputs.entries()) {
        if (placement & (1 << index)) present.add(yield* local.put(input))
        if (placement & (8 << index)) present.add(yield* remote.put(input))
      }
      const s = Combined.make({ local, remote })
      expect(yield* s.findMissing([...ids, ...ids])).toEqual(ids.filter((id) => !present.has(id)))
      for (const id of ids) expect(yield* s.has(id)).toBe(present.has(id))
    }
  })))

it.effect("all four-step read and publish histories match the two-tier occupancy model", () =>
  withCrypto(Effect.gen(function*() {
    const value = bytes("sample")
    const key = sha256(value)
    for (let history = 0; history < 81; history++) {
      const local = Store.makeMemory()
      const remote = Store.makeMemory()
      const s = Combined.make({ local, remote })
      let here = false
      let there = false
      for (let n = 0; n < 4; n++) {
        const action = Math.floor(history / 3 ** n) % 3
        if (action === 0) {
          yield* local.put(value)
          here = true
        }
        if (action === 1) {
          yield* remote.put(value)
          there = true
        }
        if (action === 2) {
          if (here || there) {
            expect(yield* s.get(key)).toEqual(value)
            here = true
          } else expect(yield* Effect.flip(s.get(key))).toMatchObject({ code: "artifact_missing" })
        }
        expect([yield* local.has(key), yield* remote.has(key)]).toEqual([here, there])
      }
    }
  })))

it.effect("all reply words of length up to three satisfy ordered intersection and uniqueness", () =>
  withCrypto(Effect.gen(function*() {
    let missing: string[] = []
    const h = cache(() => Response.json({ missing }))
    const s = yield* h.store
    const alphabet = ["x", "y", "other"]
    for (let length = 0; length <= 3; length++) {
      for (let word = 0; word < 3 ** length; word++) {
        missing = Array.from({ length }, (_, i) => alphabet[Math.floor(word / 3 ** i) % 3]!)
        const expected = [...new Set(missing.filter((id) => id === "x" || id === "y"))]
        expect(yield* s.findMissing(["x", "y", "x"])).toEqual(expected)
      }
    }
  })))

it.effect("all contiguous fragmentations of a short binary download preserve the byte sequence", () =>
  withCrypto(Effect.gen(function*() {
    const data = Uint8Array.of(0, 1, 2, 255, 4, 5)
    const key = sha256(data)
    for (let cuts = 0; cuts < 1 << (data.length - 1); cuts++) {
      const host = cache(() =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              let start = 0
              for (let i = 1; i < data.length; i++) {
                if (cuts & (1 << (i - 1))) {
                  controller.enqueue(data.slice(start, i))
                  start = i
                }
              }
              controller.enqueue(data.slice(start))
              controller.close()
            }
          })
        ), { maxDownloadBytes: data.length })
      expect(Uint8Array.from(yield* (yield* host.store).get(key))).toEqual(data)
    }
  })))

it.effect("seeded batches agree with the first occurrence order of absent ids", () =>
  withCrypto(Effect.gen(function*() {
    const s = Store.makeMemory()
    const a = yield* s.put(bytes("a"))
    const b = yield* s.put(bytes("b"))
    const requests = fc.array(fc.constantFrom(a, b, "c", "d", "e"), { maxLength: 24 })
    for (const ids of fc.sample(requests, { seed: 937, numRuns: 60 })) {
      const expected = ids.filter((value, index) => value !== a && value !== b && ids.indexOf(value) === index)
      expect(yield* s.findMissing(ids.values())).toEqual(expected)
    }
  })))

it.effect("seeded offset views survive remote publication and detached reads", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const remote = yield* host.store
    for (const data of fc.sample(fc.uint8Array({ maxLength: 128 }), { seed: 439, numRuns: 32 })) {
      const buffer = Uint8Array.of(8, 9, ...data, 10)
      const key = yield* remote.put(buffer.subarray(2, buffer.length - 1))
      buffer.fill(255)
      expect(Uint8Array.from(yield* remote.get(key))).toEqual(data)
    }
  })))

it.effect("seeded shared cache histories recover after arbitrary remote evictions", () =>
  withCrypto(Effect.gen(function*() {
    const host = cache()
    const remote = yield* host.store
    const local = Store.makeMemory()
    const s = Combined.make({ local, remote })
    const input = bytes("model")
    const id = sha256(input)
    let here = false
    let there = false
    const action = fc.constantFrom("evict", "local", "shared", "both", "read")
    for (const op of fc.sample(action, { seed: 3097, numRuns: 40 })) {
      if (op === "evict") {
        host.objects.delete(id)
        there = false
      }
      if (op === "local") {
        yield* local.put(input)
        here = true
      }
      if (op === "shared") {
        yield* remote.put(input)
        there = true
      }
      if (op === "both") {
        yield* s.put(input)
        here = true
        there = true
      }
      if (op === "read") {
        if (here || there) {
          expect(yield* s.get(id)).toEqual(input)
          here = true
        } else expect(yield* Effect.flip(s.get(id))).toMatchObject({ code: "artifact_missing" })
      }
      expect(yield* s.has(id)).toBe(here || there)
      expect(yield* remote.has(id)).toBe(there)
      expect(yield* local.has(id)).toBe(here)
    }
  })))
it.effect("seeded file lifecycle traces agree with a map of live artifact sizes", () =>
  inDirectory(({ store, sweep }) =>
    Effect.gen(function*() {
      const inputs = [bytes("one"), bytes("longer"), bytes("🙂"), new Uint8Array()]
      const sizes = new Map<string, number>()
      const step = fc.tuple(fc.integer({ min: 0, max: 3 }), fc.boolean())
      for (const [i, put] of fc.sample(step, { seed: 187, numRuns: 40 })) {
        const input = inputs[i]!
        const id = sha256(input)
        if (put) {
          yield* store.put(input)
          sizes.set(id, input.length)
        } else expect(yield* sweep.remove(id)).toBe(sizes.delete(id))
        const entries = yield* sweep.inventory
        expect(entries).toHaveLength(sizes.size)
        expect(new Map(entries.map((x) => [x.digest, x.sizeBytes]))).toEqual(sizes)
      }
    })
  ))
