import { Effect, Stream } from "effect"
import { bench } from "vitest"
import { encode, files, source, stats } from "./AdapterFixtures.ts"
import { capture, interpreter, output, request } from "./AdapterInterpreter.ts"

const budget = { time: 100, iterations: 5, warmupTime: 20, warmupIterations: 1 }
const document = "café λ\n".repeat(8192)
const contents = encode(document)
let written = 0
const fs = files({
  readFile: async () => contents,
  writeFile: async (_, data) => {
    written = data.length
  },
  stat: async () => stats({ size: contents.length })
})
bench("decode a UTF-8 report", async () => {
  const text = await Effect.runPromise(fs.readFileString("report"))
  if (text !== document) throw new Error("invalid decode")
}, budget)
bench("encode and write a UTF-8 report", async () => {
  written = 0
  await Effect.runPromise(fs.writeFileString("report", document))
  if (written !== contents.length) throw new Error("invalid byte length")
}, budget)
bench("map a directory listing of 64 stat results", async () => {
  const entries = await Effect.runPromise(
    Effect.forEach(Array.from({ length: 64 }, (_, i) => String(i)), (path) => fs.stat(path))
  )
  if (entries.length !== 64 || entries[63]!.size !== BigInt(contents.length)) throw new Error("missing metadata")
}, budget)

const data = Uint8Array.from({ length: 128 * 1024 }, (_, i) => i % 256)
bench("stream 128 KiB using default reads", async () => {
  const mount = source(data)
  const chunks = await Effect.runPromise(Stream.runCollect(mount.fs.stream("report")))
  if (chunks.length !== 2 || chunks[1]![65535] !== 255 || mount.closes.length !== 1) throw new Error("partial read")
}, budget)
bench("seek and read a bounded window over short reads", async () => {
  const mount = source(data, 512)
  const chunks = await Effect.runPromise(
    Stream.runCollect(mount.fs.stream("report", { offset: 65539, bytesToRead: 16384, chunkSize: 4096 }))
  )
  if (chunks.length !== 32 || chunks[0]![0] !== 3 || mount.reads.length !== 32) throw new Error("invalid window")
}, budget)
bench("read only the first KiB and finalize the stream", async () => {
  const mount = source(data)
  const chunks = await Effect.runPromise(
    Stream.runCollect(mount.fs.stream("report", { chunkSize: 1024 }).pipe(Stream.take(1)))
  )
  if (chunks[0]?.length !== 1024 || mount.closes.length !== 1 || mount.reads.length !== 1) {
    throw new Error("invalid prefix")
  }
}, budget)
bench("capture and replay a buffered interpreter's output channels", async () => {
  const result = await Effect.runPromise(capture({}, output(document, "done")))
  if (result.all.length !== 2 || result.all[0]!.length !== contents.length || result.all[1]!.length !== 4) {
    throw new Error("incomplete capture")
  }
}, budget)
bench("split 8192 lines through the process service", async () => {
  const lines = await Effect.runPromise(
    Effect.flatMap(interpreter(async () => output(document, "")), (s) => s.lines(request()))
  )
  if (lines.length !== 8192 || lines[8191] !== "café λ") throw new Error("invalid transcript")
}, budget)
