import { Cause, Effect, Exit, Stream } from "effect"
import * as node from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { make } from "../src/BrowserFileSystem/make.ts"

// Every subset of the four interior boundaries partitions these five bytes
// into a legal sequence of short reads. The first two file bytes are skipped.
const data = Uint8Array.of(91, 92, 0, 255, 2, 128, 4)
const offset = 2
const endings = ["byte limit", "chunk limit", "EOF", "missing file", "invalid count"] as const

it.each(endings)("finite model: every partition of a five-byte prefix followed by %s", async (ending) => {
  const root = await node.mkdtemp(join(tmpdir(), "flows-prefix-"))
  const path = join(root, "data")
  try {
    await node.writeFile(path, data)
    for (let mask = 0; mask < 16; mask++) {
      const starts = [0, ...[1, 2, 3, 4].filter((i) => mask & (1 << (i - 1)))]
      const chunks = starts.map((start, i) => data.slice(offset + start, offset + (starts[i + 1] ?? 5)))
      const label = `read lengths: ${chunks.map((chunk) => chunk.length).join(", ")}`
      const bytesToRead = ending === "byte limit" ? 5 : 6
      const demand = ending === "chunk limit" ? chunks.length : chunks.length + 1
      const missing = Object.assign(new Error("file disappeared"), { code: "ENOENT" })
      const calls: Array<[number, number, number]> = []
      const delivered: Uint8Array[] = []
      let closes = 0
      const fs = make({
        ...node,
        open: async (name, flag) => {
          const handle = await node.open(name, flag)
          return {
            read: async (buffer, start, length, position) => {
              const index = calls.length
              calls.push([position, length, buffer.byteLength])
              const chunk = chunks[index]
              if (chunk) return handle.read(buffer, start, Math.min(length, chunk.length), position)
              if (index > chunks.length) throw new Error("read past terminal response")
              if (ending === "EOF") return handle.read(buffer, start, length, position)
              // Two is within chunkSize, but exceeds the one remaining byte.
              if (ending === "invalid count") return { bytesRead: 2 }
              throw missing
            },
            close: async () => {
              await handle.close()
              closes++
            }
          }
        }
      })
      const consume = fs.stream(path, { offset, bytesToRead, chunkSize: 6 }).pipe(
        Stream.take(demand),
        Stream.runForEach((chunk) => Effect.sync(() => delivered.push(chunk)))
      )
      const outcome = await Effect.runPromise(Effect.match(consume, {
        onSuccess: () => "complete",
        onFailure: (error) => error.reason
      }))
      if (ending === "invalid count" || ending === "missing file") {
        expect(outcome, label).toMatchObject({
          _tag: ending === "invalid count" ? "Unknown" : "NotFound",
          method: "stream.read",
          pathOrDescriptor: path,
          cause: ending === "invalid count" ? expect.any(RangeError) : missing
        })
      } else {
        expect(outcome, label).toBe("complete")
      }
      const probes = ending === "byte limit" || ending === "chunk limit" ? starts : [...starts, 5]
      expect(calls, label).toEqual(probes.map((i) => [offset + i, bytesToRead - i, bytesToRead - i]))
      expect(delivered, label).toEqual(chunks)
      expect(closes, label).toBe(1)
    }
  } finally {
    await node.rm(root, { recursive: true, force: true })
  }
})

it("releases a handle acquired during cancellation without issuing its first read", async () => {
  const controller = new AbortController()
  const events: string[] = []
  const fs = make({
    ...node,
    open: async () => {
      // Cancel while the acquisition promise is pending, before it hands off the handle.
      await Promise.resolve()
      controller.abort()
      events.push("opened")
      return {
        read: async () => {
          events.push("read")
          return { bytesRead: 0 }
        },
        close: async () => {
          await Promise.resolve()
          events.push("closed")
        }
      }
    }
  })
  const exit = await Effect.runPromiseExit(Stream.runDrain(fs.stream("pending")), { signal: controller.signal })
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
  expect(events).toEqual(["opened", "closed"])
})
