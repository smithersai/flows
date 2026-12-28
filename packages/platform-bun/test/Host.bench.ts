import { Jj } from "@smthrs/jj"
import { Effect, FileSystem, Path, Stream } from "effect"
import { HttpClient } from "effect/unstable/http/HttpClient"
import * as Request from "effect/unstable/http/HttpClientRequest"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { bench } from "vitest"
import { exchange, host, url, workspace } from "./HostFixtures.ts"

const budget = { time: 100, iterations: 4, warmupTime: 15, warmupIterations: 1 }
bench("build, resolve and release all five Bun host ports", async () => {
  const services = await Effect.runPromise(
    host(Effect.all([FileSystem.FileSystem, Path.Path, Jj, HttpClient, ChildProcessSpawner] as const))
  )
  if (services.some((service) => service === undefined)) throw new Error("incomplete host")
}, budget)
bench("derive 256 relative document links through the host path service", async () => {
  const links = await Effect.runPromise(
    host(
      Effect.map(
        Path.Path,
        (path) =>
          Array.from({ length: 256 }, (_, i) => path.relative("/docs/current", path.join("/media", String(i), "cover")))
      )
    )
  )
  if (links[255] !== "../../media/255/cover") throw new Error("invalid link")
}, budget)
const report = "café λ\n".repeat(8192)
bench("save and reopen a scoped report", async () => {
  const text = await Effect.runPromise(host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    yield* fs.writeFileString(file("report"), report)
    return yield* fs.readFileString(file("report"))
  })))
  if (text !== report) throw new Error("incomplete report")
}, budget)
const bytes = new Uint8Array(128 * 1024).fill(42)
bench("publish a staged binary file and stream a 32 KiB window", async () => {
  const chunks = await Effect.runPromise(host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    yield* fs.writeFile(file("part"), bytes)
    yield* fs.rename(file("part"), file("published"))
    return yield* Stream.runCollect(fs.stream(file("published"), { offset: 4096, bytesToRead: 32768, chunkSize: 4096 }))
  })))
  if (chunks.reduce((sum, c) => sum + c.length, 0) !== 32768 || chunks[0]?.[0] !== 42) {
    throw new Error("incomplete window")
  }
}, budget)
const post = Request.post(url).pipe(Request.bodyText(report))
bench("round-trip a buffered report through scoped fetch", async () => {
  const text = await Effect.runPromise(host(Effect.gen(function*() {
    const { response } = yield* exchange(post, (call) => new Response(call.init.body))
    return yield* response.text
  })))
  if (text !== report) throw new Error("changed payload")
}, budget)
bench("eight concurrent offline JSON reads in a single aggregate", async () => {
  const results = await Effect.runPromise(
    host(Effect.forEach(Array.from({ length: 8 }, (_, i) => i), (id) =>
      Effect.gen(function*() {
        const { response } = yield* exchange(Request.get(url + "/" + id), (call) => Response.json(call.url.pathname))
        return yield* response.json
      }), { concurrency: 8 }))
  )
  if (results.length !== 8 || results[7] !== "/data/7") throw new Error("missing response")
}, budget)
