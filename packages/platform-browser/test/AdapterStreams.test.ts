import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Exit, Fiber, Stream } from "effect"
import { collect, decode, encode, files, problem, source } from "./AdapterFixtures.ts"

const fixture = (maxRead?: number) => source(encode("abcdefgh"), maxRead)

it.effect("constructing a stream is lazy until a consumer runs", () =>
  Effect.gen(function*() {
    const { fs, opens } = fixture()
    const stream = fs.stream("/draft")
    expect(opens).toEqual([])
    yield* Stream.runDrain(stream)
    expect(opens).toEqual([["/draft", "r"]])
  }))
it.effect("replaying one stream opens independent handles at the same offset", () =>
  Effect.gen(function*() {
    const { fs, reads, closes } = fixture()
    const stream = fs.stream("a", { offset: 2, bytesToRead: 2 })
    expect(yield* collect(stream)).toEqual(encode("cd"))
    expect(yield* collect(stream)).toEqual(encode("cd"))
    expect(reads.map((r) => [r.handle, r.position])).toEqual([[1, 2], [2, 2]])
    expect(closes).toEqual([1, 2])
  }))
it.effect("an empty stream closes on the first EOF without a zero-sized chunk", () =>
  Effect.gen(function*() {
    const { fs, closes, reads } = source(new Uint8Array())
    expect(yield* Stream.runCollect(fs.stream("/empty"))).toEqual([])
    expect(reads).toHaveLength(1)
    expect(closes).toEqual([1])
  }))
it.effect("an offset beyond the end is passed to the handle without stat", () =>
  Effect.gen(function*() {
    const { fs, reads } = fixture()
    expect(yield* collect(fs.stream("a", { offset: 32 }))).toHaveLength(0)
    expect(reads.map((r) => r.position)).toEqual([32])
  }))
it.effect("the default read allocation is 64 KiB even for an unbounded request", () =>
  Effect.gen(function*() {
    const { fs, reads } = fixture()
    yield* Stream.runDrain(fs.stream("a"))
    expect(reads[0]!.capacity).toBe(65536)
  }))
it.effect("a small requested range bounds the very first allocation", () =>
  Effect.gen(function*() {
    const { fs, reads } = fixture()
    yield* Stream.runDrain(fs.stream("a", { bytesToRead: 3, chunkSize: 4096 }))
    expect(reads).toEqual([{ handle: 1, length: 3, capacity: 3, offset: 0, position: 0 }])
  }))
it.effect("exact bounded reads skip the usual EOF probe", () =>
  Effect.gen(function*() {
    const { fs, reads } = fixture()
    yield* Stream.runDrain(fs.stream("a", { chunkSize: 4, bytesToRead: 8 }))
    expect(reads.map((r) => r.position)).toEqual([0, 4])
  }))
it.effect("an unbounded exact multiple probes EOF once", () =>
  Effect.gen(function*() {
    const { fs, reads } = fixture()
    yield* Stream.runDrain(fs.stream("a", { chunkSize: 4 }))
    expect(reads.map((r) => r.position)).toEqual([0, 4, 8])
  }))
it.effect("an early EOF terminates a longer bounded request", () =>
  Effect.gen(function*() {
    const { fs, reads } = fixture()
    const value = yield* collect(fs.stream("a", { offset: 5, bytesToRead: 30, chunkSize: 8 }))
    expect(decode(value)).toBe("fgh")
    expect(reads.map((r) => r.position)).toEqual([5, 8])
  }))
it.effect("a negative byte budget skips all reads but releases the acquired handle", () =>
  Effect.gen(function*() {
    const { fs, reads, closes } = fixture()
    yield* Stream.runDrain(fs.stream("a", { bytesToRead: -2 }))
    expect(reads).toEqual([])
    expect(closes).toEqual([1])
  }))
it.effect("nonpositive chunks make progress one byte at a time", () =>
  Effect.gen(function*() {
    for (const chunkSize of [-3, 0]) {
      const { fs, reads } = fixture()
      const chunks = yield* Stream.runCollect(fs.stream("a", { chunkSize, bytesToRead: 3 }))
      expect(chunks.map(decode)).toEqual(["a", "b", "c"])
      expect(reads.map((r) => r.length)).toEqual([1, 1, 1])
    }
  }))
it.effect("bigint offsets, sizes and ranges are accepted together", () =>
  Effect.gen(function*() {
    const { fs } = fixture()
    const chunks = yield* Stream.runCollect(fs.stream("a", { offset: 1n, bytesToRead: 5n, chunkSize: 3n }))
    expect(chunks.map(decode)).toEqual(["bcd", "ef"])
  }))
it.effect("short reads reduce the budget by bytes returned rather than bytes requested", () =>
  Effect.gen(function*() {
    const { fs, reads } = fixture(2)
    const chunks = yield* Stream.runCollect(fs.stream("a", { offset: 1, bytesToRead: 5, chunkSize: 4 }))
    expect(chunks.map(decode)).toEqual(["bc", "de", "f"])
    expect(reads.map((r) => [r.position, r.length])).toEqual([[1, 4], [3, 3], [5, 1]])
  }))
it.effect("short final reads expose only the initialized part of a backend buffer", () =>
  Effect.gen(function*() {
    const fs = files({
      open: async () => ({
        read: async (buffer) => {
          buffer.fill(99)
          buffer[0] = 55
          return { bytesRead: 1 }
        },
        close: async () => {}
      })
    })
    const chunks = yield* Stream.runCollect(fs.stream("a", { bytesToRead: 3 }))
    expect(chunks.map((chunk) => [...chunk])).toEqual([[55], [55], [55]])
  }))
it.effect("retained chunks own independent backing arrays", () =>
  Effect.gen(function*() {
    const { fs } = fixture()
    const chunks = yield* Stream.runCollect(fs.stream("a", { chunkSize: 4 }))
    expect(chunks[0]!.buffer).not.toBe(chunks[1]!.buffer)
    chunks[0]!.fill(0)
    expect(decode(chunks[1]!)).toBe("efgh")
  }))
it.effect("offset and length select bytes even through the middle of a UTF-8 character", () =>
  Effect.gen(function*() {
    const { fs } = source(encode("a🌍b"))
    expect(yield* collect(fs.stream("a", { offset: 2, bytesToRead: 2 }))).toEqual(Uint8Array.of(159, 140))
  }))
it.effect("a text consumer can reconstruct multibyte data from single-byte chunks", () =>
  Effect.gen(function*() {
    const text = "Å 世界 🌍"
    const { fs } = source(encode(text), 1)
    expect(yield* Stream.mkString(Stream.decodeText(fs.stream("a")))).toBe(text)
  }))
it.effect("a failing consumer closes the current handle without advancing the cursor", () =>
  Effect.gen(function*() {
    const { fs, reads, closes } = fixture()
    const failure = yield* Effect.flip(Stream.runForEach(fs.stream("a", { chunkSize: 2 }), () => Effect.fail("stop")))
    expect(failure).toBe("stop")
    expect(reads).toHaveLength(1)
    expect(closes).toEqual([1])
  }))
it.effect("a consumer defect releases a handle before the failure is observed", () =>
  Effect.gen(function*() {
    const { fs, closes } = fixture()
    const exit = yield* Effect.exit(Stream.runForEach(fs.stream("a"), () => Effect.die("render")))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(closes).toEqual([1])
  }))
it.effect("interruption while a consumer is paused releases the file", () =>
  Effect.gen(function*() {
    const { fs, closes } = fixture()
    const ready = yield* Deferred.make<void>()
    const reader = yield* Effect.forkChild(
      Stream.runForEach(fs.stream("a"), () => Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)))
    )
    yield* Deferred.await(ready)
    yield* Fiber.interrupt(reader)
    expect(closes).toEqual([1])
  }))
it.effect("zero-byte requests still surface open errors", () =>
  Effect.gen(function*() {
    const fs = files({
      open: async () => {
        throw problem("ENOENT")
      }
    })
    const err = yield* Effect.flip(Stream.runDrain(fs.stream("absent", { bytesToRead: 0 })))
    expect(err.reason).toMatchObject({ method: "stream", _tag: "NotFound", pathOrDescriptor: "absent" })
  }))
it.effect("a short read followed by EOF cannot start a third read", () =>
  Effect.gen(function*() {
    let calls = 0
    const fs = files({
      open: async () => ({
        read: async (buffer) => {
          calls++
          buffer[0] = 1
          return { bytesRead: calls === 2 ? 0 : 1 }
        },
        close: async () => {}
      })
    })
    expect(yield* collect(fs.stream("a", { bytesToRead: 5 }))).toEqual(Uint8Array.of(1))
    expect(calls).toBe(2)
  }))
it.effect("reopening after read failure retries the original byte range", () =>
  Effect.gen(function*() {
    let opens = 0
    const positions: number[] = []
    const fs = files({
      open: async () => {
        opens++
        return {
          read: async (buffer, _, __, position) => {
            positions.push(position)
            if (opens === 1) throw problem("EIO")
            buffer[0] = 8
            return { bytesRead: 1 }
          },
          close: async () => {}
        }
      }
    })
    const op = collect(fs.stream("/a", { offset: 4, bytesToRead: 1 }))
    yield* Effect.flip(op)
    expect(yield* op).toEqual(Uint8Array.of(8))
    expect(positions).toEqual([4, 4])
  }))
it.effect("a handle can disappear between open and first read with the path retained", () =>
  Effect.gen(function*() {
    const cause = problem("ENOENT")
    const fs = files({
      open: async () => ({
        read: async () => {
          throw cause
        },
        close: async () => {}
      })
    })
    const err = yield* Effect.flip(Stream.runDrain(fs.stream("/moved")))
    expect(err.reason).toMatchObject({ _tag: "NotFound", method: "stream.read", pathOrDescriptor: "/moved", cause })
  }))
it.effect("two parallel consumers receive their own complete range and close independently", () =>
  Effect.gen(function*() {
    const { fs, opens, closes } = fixture(1)
    const result = yield* Effect.all([
      collect(fs.stream("a", { bytesToRead: 3 })),
      collect(fs.stream("a", { offset: 3 }))
    ], { concurrency: 2 })
    expect(result.map(decode)).toEqual(["abc", "defgh"])
    expect(opens).toHaveLength(2)
    expect(closes.sort()).toEqual([1, 2])
  }))
it.effect("normal completion awaits asynchronous close before returning to the caller", () =>
  Effect.gen(function*() {
    const order: string[] = []
    const fs = files({
      open: async () => ({
        read: async () => ({ bytesRead: 0 }),
        close: async () => {
          await Promise.resolve()
          order.push("close")
        }
      })
    })
    yield* Stream.runDrain(fs.stream("/report"))
    order.push("done")
    expect(order).toEqual(["close", "done"])
  }))
