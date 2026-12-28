import { expect, it } from "@effect/vitest"
import { Effect, Option, Stream } from "effect"
import { bytes, collect, decode, encode, files, source, stats } from "./AdapterFixtures.ts"
import { capture, output } from "./AdapterInterpreter.ts"

it.effect("finite model: all bounded windows across a four-byte file agree with the clipped interval", () =>
  Effect.gen(function*() {
    const data = Uint8Array.of(8, 9, 10, 11)
    for (let offset = -1; offset <= 5; offset++) {
      for (let bytesToRead = -1; bytesToRead <= 6; bytesToRead++) {
        for (const chunkSize of [1, 3]) {
          const { fs, closes } = source(data)
          const actual = yield* collect(fs.stream("f", { offset, bytesToRead, chunkSize }))
          const start = Math.max(offset, 0)
          expect(actual).toEqual(data.slice(start, start + Math.max(bytesToRead, 0)))
          expect(closes).toEqual([1])
        }
      }
    }
  }))

it.effect("finite model: demand stops at the earlier of the requested chunk count and EOF", () =>
  Effect.gen(function*() {
    const data = encode("1234567")
    for (let chunkSize = 1; chunkSize <= 8; chunkSize++) {
      for (let limit = 1; limit <= 8; limit++) {
        const { fs, reads, closes } = source(data)
        const result = yield* collect(fs.stream("f", { chunkSize }).pipe(Stream.take(limit)))
        expect(result).toEqual(data.slice(0, chunkSize * limit))
        expect(reads).toHaveLength(Math.min(limit, Math.ceil(data.length / chunkSize) + 1))
        expect(closes).toEqual([1])
      }
    }
  }))

it.effect("finite model: direct and wrapped dispositions independently select the combined transcript", () =>
  Effect.gen(function*() {
    const modes = ["pipe", "ignore", "inherit", "overlapped"] as const
    for (const out of modes) {
      for (const err of modes) {
        for (const stdout of [out, { stream: out }]) {
          for (const stderr of [err, { stream: err }]) {
            const actual = yield* capture({ stdout, stderr })
            const a = out === "pipe" || out === "overlapped" ? ["out"] : []
            const b = err === "pipe" || err === "overlapped" ? ["err"] : []
            expect(actual.stdout.map(decode)).toEqual(a)
            expect(actual.stderr.map(decode)).toEqual(b)
            expect(actual.all.map(decode)).toEqual([...a, ...b])
          }
        }
      }
    }
  }))

it.effect("finite model: absent, false and true read/write requests select the corresponding backend flags", () =>
  Effect.gen(function*() {
    const modes: Array<number | undefined> = []
    const fs = files({
      access: async (_, mode) => {
        modes.push(mode)
      }
    })
    for (const read of [{}, { readable: false }, { readable: true }]) {
      for (const write of [{}, { writable: false }, { writable: true }]) yield* fs.access("f", { ...read, ...write })
    }
    expect(modes).toEqual([0, 0, 2, 0, 0, 2, 4, 4, 6])
  }))

const seed = Number(process.env["FC_SEED"] ?? 20261227) >>> 0
function generator(lane: number) {
  let state = (seed + lane) >>> 0
  return (bound: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor((state / 4294967296) * bound)
  }
}
const alphabet = ["A", "λ", "🌸", "\r", "\n", "\u0000", "日", "e\u0301", " ", "\t", "'", "/"]
const text = (draw: (bound: number) => number) =>
  Array.from({ length: draw(64) }, () => alphabet[draw(alphabet.length)]!).join("")

it.effect(
  "property: irregular short reads preserve each byte and monotonically exhaust the budget, seed " + seed,
  () =>
    Effect.gen(function*() {
      const draw = generator(1)
      for (let n = 0; n < 40; n++) {
        const data = Uint8Array.from({ length: draw(130) }, () => draw(256))
        const offset = draw(24), bytesToRead = draw(144), chunkSize = 1 + draw(32)
        let next = offset
        const fs = files({
          open: async () => ({
            close: async () => {},
            read: async (buffer, start, length, position) => {
              expect(position).toBe(next)
              expect(length).toBe(Math.min(chunkSize, offset + bytesToRead - next))
              const actual = data.subarray(position, position + 1 + draw(length))
              buffer.set(actual, start)
              next += actual.length
              return { bytesRead: actual.length }
            }
          })
        })
        expect(yield* collect(fs.stream("f", { offset, bytesToRead, chunkSize }))).toEqual(
          data.slice(offset, offset + bytesToRead)
        )
      }
    })
)

it.effect(
  "property: adjacent independent windows reconstruct a binary file under different chunking, seed " + seed,
  () =>
    Effect.gen(function*() {
      const draw = generator(2)
      for (let n = 0; n < 40; n++) {
        const data = Uint8Array.from({ length: draw(256) }, () => draw(256))
        const split = draw(data.length + 1)
        const { fs, closes } = source(data, 1 + draw(17))
        const [left, right] = yield* Effect.all([
          collect(fs.stream("f", { bytesToRead: split, chunkSize: 1 + draw(31) })),
          collect(fs.stream("f", { offset: split, chunkSize: 1 + draw(31) }))
        ], { concurrency: 2 })
        expect(bytes([left, right])).toEqual(data)
        expect(closes.sort()).toEqual([1, 2])
      }
    })
)

it.effect("property: text writes survive reads from padded backend views, seed " + seed, () =>
  Effect.gen(function*() {
    const draw = generator(3)
    for (let n = 0; n < 64; n++) {
      let stored: Uint8Array = new Uint8Array()
      const value = text(draw)
      const fs = files({
        writeFile: async (_, data) => {
          const pad = 1 + draw(9)
          const page = new Uint8Array(data.length + pad + 10).fill(255)
          page.set(data, pad)
          stored = page.subarray(pad, pad + data.length)
        },
        readFile: async () => stored
      })
      yield* fs.writeFileString("f", value)
      expect(stored).toEqual(encode(value))
      expect(yield* fs.readFileString("f")).toBe(value)
    }
  }))

it.effect(
  "property: metadata preserves large integer sizes and signed epoch times across reads, seed " + seed,
  () =>
    Effect.gen(function*() {
      const draw = generator(4)
      let current = stats()
      const fs = files({ stat: async () => current })
      const lookup = fs.stat("f")
      for (let n = 0; n < 80; n++) {
        current = stats({ size: draw(2 ** 48), mode: draw(0o10000), mtimeMs: draw(4e12) - 2e12 })
        const info = yield* lookup
        expect(info.size).toBe(BigInt(current.size))
        expect(info.mode).toBe(current.mode)
        expect(Option.getOrThrow(info.mtime).getTime()).toBe(current.mtimeMs)
      }
    })
)

it.effect(
  "property: arbitrary UTF-8 channel pairs concatenate without a separator or a change to status, seed " + seed,
  () =>
    Effect.gen(function*() {
      const draw = generator(5)
      for (let n = 0; n < 40; n++) {
        const result = output(text(draw), text(draw), draw(256))
        const actual = yield* capture({}, result)
        expect(bytes(actual.all)).toEqual(encode(result.stdout + result.stderr))
        expect(actual.all).toHaveLength(Number(result.stdout !== "") + Number(result.stderr !== ""))
        expect(actual.code).toBe(result.exitCode)
      }
    })
)
