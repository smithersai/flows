import { expect, it } from "@effect/vitest"
import { format } from "@smthrs/capability/Capability"
import { PermissionRequired } from "@smthrs/capability/Permission"
import * as Browser from "@smthrs/platform-browser/BrowserFileSystem"
import { Effect, Fiber, FileSystem, Random, Stream } from "effect"
import { FastCheck as fc } from "effect/testing"
import * as Events from "../src/GrantEvent.ts"
import { envelopeSignature, GrantStore } from "../src/GrantStore.ts"
import * as Test from "../src/test/TestGrantStore.ts"
import * as Host from "../src/test/TestHost.ts"
import { a, ask, b, envelope, pattern, read, recording } from "./DecisionFixtures.ts"
it.effect("all two-decision traces match a model of pending versus persistent choices", () =>
  Effect.scoped(Effect.gen(function*() {
    const resolutions = ["once", "run", "remembered", "deny"] as const
    for (const first of resolutions) {
      for (const second of resolutions) {
        const { s, events } = yield* recording()
        const x = yield* ask(s, a)
        const y = yield* ask(s, b)
        for (const [request, resolution] of [[x, first], [y, second]] as const) {
          yield* s.reply(request.id, resolution)
          if (resolution === "deny") yield* Effect.flip(Fiber.join(request.fiber))
          else yield* Fiber.join(request.fiber)
        }
        expect(events.map((x) => x.eventType)).toEqual(
          [first, second].map((choice) => "flows.kernel.grant." + (choice === "deny" ? "denied" : choice) + ".v1")
        )
        for (const [cap, choice] of [[a, first], [b, second]] as const) {
          if (choice === "run" || choice === "remembered") yield* s.check(cap)
          else {
            const next = yield* ask(s, cap)
            yield* Fiber.interrupt(next.fiber)
          }
        }
        expect(yield* s.list).toEqual([])
      }
    }
  })))

it.effect("every pair of three-item envelopes produces the set union with one record per distinct nonempty set", () =>
  Effect.scoped(Effect.gen(function*() {
    const caps = [a, b, read("c")]
    for (let first = 0; first < 8; first++) {
      for (let second = 0; second < 8; second++) {
        const { s, events } = yield* recording({ attended: false })
        for (const mask of [first, second]) {
          const patterns = caps.filter((_, i) => mask & (1 << i)).map(pattern)
          yield* s.grantEnvelope({ ...envelope, patterns })
        }
        for (const [i, cap] of caps.entries()) {
          if ((first | second) & (1 << i)) yield* s.check(cap)
          else expect(yield* Effect.flip(s.check(cap))).toBeInstanceOf(PermissionRequired)
        }
        expect(events).toHaveLength(new Set([first, second].filter(Boolean)).size)
      }
    }
  })))

it.effect("all resolution orders of three requests preserve the exact pending subsequence", () =>
  Effect.scoped(Effect.gen(function*() {
    for (const i of [0, 1, 2]) {
      for (const j of [0, 1, 2]) {
        if (i === j) continue
        const { s, events } = yield* recording()
        const requests = [yield* ask(s, a), yield* ask(s, b), yield* ask(s, read("c"))]
        const ids = requests.map((q) => q.id)
        for (const index of [i, j, 3 - i - j]) {
          const q = requests[index]!
          yield* s.reply(q.id, "once")
          yield* Fiber.join(q.fiber)
          ids.splice(ids.indexOf(q.id), 1)
          expect((yield* s.list).map((x) => x.requestId)).toEqual(ids)
        }
        expect(events).toHaveLength(3)
      }
    }
  })))

it.effect("all contiguous read windows of a five-byte fixture match a byte-slice model", () =>
  Effect.scoped(Effect.gen(function*() {
    const data = Uint8Array.of(255, 0, 2, 128, 3)
    const fs = Browser.make(Host.makeMemoryFs())
    yield* fs.writeFile("/file", data)
    for (let offset = 0; offset <= 6; offset++) {
      for (let length = 0; length <= 6; length++) {
        for (let size = 1; size <= 3; size++) {
          const chunks = Array.from(
            yield* Stream.runCollect(fs.stream("/file", { offset, bytesToRead: length, chunkSize: size }))
          )
          const expected = data.slice(offset, offset + length)
          expect(chunks.flatMap((chunk) => Array.from(chunk))).toEqual([...expected])
          expect(chunks.length).toBe(Math.ceil(expected.length / size))
        }
      }
    }
  })))

it.effect("all three-step write and remove traces match a two-leaf directory model", () =>
  Effect.scoped(Effect.gen(function*() {
    for (let trace = 0; trace < 64; trace++) {
      const fs = Browser.make(Host.makeMemoryFs())
      const live = new Set<string>()
      for (let i = 0; i < 3; i++) {
        const step = Math.floor(trace / 4 ** i) % 4
        const file = step % 2 === 0 ? "a" : "b"
        if (step < 2) {
          yield* fs.writeFile("/" + file, Uint8Array.of(i))
          live.add(file)
        } else {
          yield* fs.remove("/" + file, { force: true })
          live.delete(file)
        }
        expect(yield* fs.readDirectory("/")).toEqual([...live].sort())
      }
    }
  })))

it.effect("seeded mutations of a mounted directory preserve sorted membership and latest bytes", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = Browser.make(Host.makeMemoryFs())
    const files = new Map<string, Uint8Array>()
    const operation = fc.tuple(fc.constantFrom("x", "y", "z"), fc.boolean(), fc.uint8Array({ maxLength: 32 }))
    for (const [name, write, bytes] of fc.sample(operation, { seed: 809, numRuns: 60 })) {
      if (write) {
        yield* fs.writeFile("/" + name, bytes)
        files.set(name, bytes)
      } else {
        yield* fs.remove("/" + name, { force: true })
        files.delete(name)
      }
      expect(yield* fs.readDirectory("/")).toEqual([...files.keys()].sort())
      for (const [name, value] of files) expect(yield* fs.readFile("/" + name)).toEqual(value)
    }
  })))

it.effect("seeded scripted replies stay aligned across an arbitrary sequence of repeated reads", () =>
  Effect.scoped(Effect.gen(function*() {
    const choices = fc.constantFrom("once" as const, "deny" as const, "remembered" as const, "run" as const)
    for (const script of fc.sample(fc.array(choices, { maxLength: 12 }), { seed: 901, numRuns: 24 })) {
      yield* Effect.gen(function*() {
        const store = yield* GrantStore
        for (const [i, answer] of script.entries()) {
          const action = store.check(i % 2 === 0 ? a : b)
          if (answer === "deny") {
            expect(yield* Effect.flip(action)).toMatchObject({ reason: "permission request denied" })
          } else yield* action
        }
        expect(yield* Effect.flip(store.check(a))).toMatchObject({ reason: "permission reply script exhausted" })
      }).pipe(Effect.provide(Test.layerScripted(script)))
    }
  })))

it.effect("seeded allocation and withdrawal traces maintain FIFO display order without recycling ids", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const queue: string[] = []
    const actions = fc.sample(fc.boolean(), { seed: 190, numRuns: 42 })
    let allocated = 0
    for (const add of actions) {
      if (add || queue.length === 0) {
        const next = yield* ask(s, read(String(allocated)))
        allocated++
        expect(next.id).toBe("permission-" + allocated)
        queue.push(next.id)
      } else yield* s.reply(queue.shift()!, "once")
      expect((yield* s.list).map((item) => item.requestId)).toEqual(queue)
    }
    for (const id of queue) yield* s.reply(id, "once")
    expect(events).toHaveLength(allocated)
  })))

it.effect("seeded reordered predicate lists retain a canonical identity across the JSON codec", () =>
  Effect.scoped(Effect.gen(function*() {
    const ids = fc.array(fc.constantFrom("one", "two", "three", "four", "five"), { maxLength: 15 })
    for (const names of fc.sample(ids, { seed: 681, numRuns: 50 })) {
      const patterns = names.map((name) => pattern(read(name)))
      const event = new Events.EnvelopeGrant({
        eventType: "flows.kernel.grant.envelope.v1",
        runId: "r",
        scope: "run",
        planDigest: "p",
        patterns
      })
      const encoded = Events.encode(event)
      if (encoded._tag === "Failure") throw new Error("encode failure")
      const decoded = Events.decode(JSON.parse(JSON.stringify(encoded.success)))
      if (decoded._tag === "Failure" || !(decoded.success instanceof Events.EnvelopeGrant)) {
        throw new Error("decode failure")
      }
      expect(decoded.success.patterns).toEqual(patterns)
      const expected = [...new Set(names)].sort().map((name) => format(pattern(read(name))))
      expect(JSON.parse(envelopeSignature("p", "run", [...decoded.success.patterns].reverse())).patterns).toEqual(
        expected
      )
    }
  })))

it.effect("seeded host random streams replay independently of filesystem activity", () =>
  Effect.scoped(Effect.gen(function*() {
    for (const seed of fc.sample(fc.integer(), { seed: 691, numRuns: 12 })) {
      const draw = (busy: boolean) =>
        Effect.gen(function*() {
          const random = yield* Random.Random
          const fs = yield* FileSystem.FileSystem
          const values: number[] = []
          for (let i = 0; i < 6; i++) {
            if (busy) yield* fs.writeFile("/item", Uint8Array.of(i))
            values.push(random.nextDoubleUnsafe(), random.nextIntUnsafe())
          }
          return values
        }).pipe(Effect.provide(Host.layer({ seed })))
      expect(yield* draw(true)).toEqual(yield* draw(false))
    }
  })))
