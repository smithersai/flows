import { expect, it } from "@effect/vitest"
import { Jj, makeNoop } from "@smthrs/jj"
import { Effect, Stream } from "effect"
import * as Request from "effect/unstable/http/HttpClientRequest"
import * as Command from "effect/unstable/process/ChildProcess"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { exchange, get, host, payload, send, transport, url, workspace } from "./HostFixtures.ts"

it.effect("download a report, render it from the workspace and post the transformed text", () =>
  host(Effect.gen(function*() {
    const { fs, root, file } = yield* workspace
    const { response } = yield* exchange(get, () => new Response("café\n"))
    yield* Stream.run(response.stream, fs.sink(file("draft.txt")))
    const s = yield* ChildProcessSpawner
    const rendered = yield* s.string(
      Command.make(process.execPath, [
        "-e",
        "process.stdout.write(require('node:fs').readFileSync('draft.txt','utf8').toUpperCase())"
      ], { cwd: root })
    )
    const receipt = yield* exchange(
      Request.post(url).pipe(Request.bodyText(rendered)),
      async (call) => Response.json({ report: await payload(call) })
    )
    expect(yield* receipt.response.json).toEqual({ report: "CAFÉ\n" })
  })))

it.effect("a version-aware publisher sends a manifest containing its actual staged document size", () =>
  host(Effect.gen(function*() {
    const { fs, file, path } = yield* workspace
    const document = file("review.md")
    yield* fs.writeFileString(document, "☀")
    const version = makeNoop({ snapshot: (message) => Effect.succeed({ changeId: "rev-" + message }) })
    const submit = Effect.gen(function*() {
      const { changeId } = yield* (yield* Jj).snapshot(path.basename(document))
      const bytes = Number((yield* fs.stat(document)).size)
      return yield* exchange(Request.post(url).pipe(Request.bodyJsonUnsafe({ changeId, bytes })))
    })
    const { call } = yield* Effect.provideService(submit, Jj, version)
    expect(JSON.parse(yield* Effect.promise(() => payload(call)))).toEqual({ changeId: "rev-review.md", bytes: 3 })
  })))

it.effect("a conditional refresh uses the cached file for 304 and replaces it after a later update", () =>
  host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    const cache = file("report")
    const replies = [new Response("one"), new Response(null, { status: 304 }), new Response("two")]
    const { fetch } = transport(() => replies.shift()!)
    const refresh = Effect.gen(function*() {
      const response = yield* send(get, fetch)
      if (response.status !== 304) yield* fs.writeFileString(cache, yield* response.text)
      return yield* fs.readFileString(cache)
    })
    expect(yield* refresh).toBe("one")
    expect(yield* refresh).toBe("one")
    expect(yield* refresh).toBe("two")
  })))

it.effect("a binary attachment survives transport, a local file and a range upload", () =>
  host(Effect.gen(function*() {
    const { file, fs } = yield* workspace
    const { response } = yield* exchange(get, () => new Response(Uint8Array.of(1, 0, 255, 3)))
    yield* fs.writeFile(file("image"), new Uint8Array(yield* response.arrayBuffer))
    const selection = yield* Stream.runCollect(fs.stream(file("image"), { offset: 1, bytesToRead: 2 }))
    const bytes = Uint8Array.from(selection.flatMap((chunk) => [...chunk]))
    const upload = yield* exchange(Request.put(url).pipe(Request.bodyUint8Array(bytes)), (call) =>
      new Response(call.init.body))
    expect(new Uint8Array(yield* upload.response.arrayBuffer)).toEqual(Uint8Array.of(0, 255))
  })))

it.effect("a failed transport leaves the last published document intact for a retried update", () =>
  host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    yield* fs.writeFileString(file("published"), "current")
    let attempts = 0
    const { fetch } = transport(() => ++attempts === 1 ? Promise.reject(new Error("offline")) : new Response("next"))
    const publish = Effect.gen(function*() {
      const response = yield* send(get, fetch)
      yield* fs.writeFileString(file("draft"), yield* response.text)
      yield* fs.rename(file("draft"), file("published"))
    })
    expect(yield* Effect.flip(publish)).toMatchObject({ reason: { _tag: "TransportError" } })
    expect(yield* fs.readFileString(file("published"))).toBe("current")
    yield* publish
    expect(yield* fs.readFileString(file("published"))).toBe("next")
  })))

it.effect("two independent report jobs keep network responses and process outputs paired", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const jobs = yield* Effect.forEach(["west", "east"], (label) =>
      Effect.gen(function*() {
        const { fs, file, root } = yield* workspace
        const request = Request.setUrlParams(get, { region: label })
        const { response } = yield* exchange(request, (call) => new Response(call.url.searchParams.get("region")))
        yield* fs.writeFileString(file("source"), yield* response.text)
        const build = Command.make(process.execPath, [
          "-e",
          "const fs=require('node:fs');fs.copyFileSync('source','artifact')"
        ], { cwd: root })
        expect(yield* spawner.exitCode(build)).toBe(0)
        return yield* fs.readFileString(file("artifact"))
      }), { concurrency: 2 })
    expect(jobs).toEqual(["west", "east"])
  })))
