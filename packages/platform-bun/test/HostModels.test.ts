import { expect, it } from "@effect/vitest"
import { Effect, Path, Stream } from "effect"
import * as Request from "effect/unstable/http/HttpClientRequest"
import { exchange, get, host, payload, url, workspace } from "./HostFixtures.ts"

it.effect("bounded model: every three-edit history agrees with a single optional document", () =>
  host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    const operations = ["replace", "append", "remove"] as const
    for (const first of operations) {
      for (const second of operations) {
        for (const third of operations) {
          const doc = file(first + "-" + second + "-" + third)
          let expected: string | undefined
          for (const action of [first, second, third]) {
            if (action === "remove") {
              yield* fs.remove(doc, { force: true })
              expected = undefined
            } else if (action === "append") {
              yield* fs.writeFileString(doc, "+", { flag: "a" })
              expected = (expected ?? "") + "+"
            } else {
              yield* fs.writeFileString(doc, "i")
              expected = "i"
            }
            expect(yield* fs.exists(doc)).toBe(expected !== undefined)
            if (expected !== undefined) expect(yield* fs.readFileString(doc)).toBe(expected)
          }
        }
      }
    }
  })))
it.effect("bounded model: every three-component absolute path follows the directory stack", () =>
  host(Effect.gen(function*() {
    const path = yield* Path.Path
    const domain = ["", "a", "b", ".", ".."]
    for (const a of domain) {
      for (const b of domain) {
        for (const c of domain) {
          const stack: string[] = []
          for (const part of [a, b, c]) {
            if (part === "..") stack.pop()
            else if (part !== "" && part !== ".") stack.push(part)
          }
          expect(path.resolve("/", a, b, c)).toBe("/" + stack.join("/"))
        }
      }
    }
  })))
it.effect("bounded model: location and status never change POST method, body or manual disposition at dispatch", () =>
  host(Effect.gen(function*() {
    const req = Request.post(url).pipe(Request.bodyText("draft"))
    for (const status of [201, 301, 302, 303, 307, 308]) {
      for (const location of [undefined, "../next", url + "/next"]) {
        const headers = new Headers()
        if (location !== undefined) headers.set("location", location)
        const { response, call, calls } = yield* exchange(req, () => new Response(null, { status, headers }))
        expect([call.init.method, call.init.redirect, calls.length]).toEqual(["POST", "manual", 1])
        expect(yield* Effect.promise(() => payload(call))).toBe("draft")
        expect(response.status).toBe(status)
        expect(response.headers.location).toBe(location)
      }
    }
  })))

const seed = Number(process.env["FC_SEED"] ?? 20261227) >>> 0
function generator(lane: number) {
  let state = (seed + lane) >>> 0
  return (n: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return Math.floor(state / 4294967296 * n)
  }
}
const alphabet = ["é", "λ", "e\u0301", "🌸", "日", " ", "#", "%", "?", "+", "&", "=", "A"]
const label = (draw: (n: number) => number) =>
  Array.from({ length: 1 + draw(20) }, () => alphabet[draw(alphabet.length)]!).join("")

it.effect(
  "property: generated document names round-trip through the URL and filesystem services, seed " + seed,
  () =>
    host(Effect.gen(function*() {
      const draw = generator(1)
      const { file, fs, path } = yield* workspace
      for (let i = 0; i < 30; i++) {
        const name = label(draw) + ".txt"
        yield* fs.writeFileString(file(name), name)
        const fromUrl = yield* path.fromFileUrl(yield* path.toFileUrl(file(name)))
        expect(yield* fs.readFileString(fromUrl)).toBe(name)
      }
    }))
)
it.effect(
  "property: any two generated folder paths are connected by their relative route, seed " + seed,
  () =>
    host(Effect.gen(function*() {
      const draw = generator(2)
      const path = yield* Path.Path
      const folder = () => path.join("/docs", ...Array.from({ length: draw(6) }, () => label(draw)))
      for (let i = 0; i < 100; i++) {
        const a = folder(), b = folder()
        expect(path.resolve(a, path.relative(a, b))).toBe(b)
      }
    }))
)
it.effect(
  "property: generated query text survives URL serialization and a JSON response, seed " + seed,
  () =>
    host(Effect.gen(function*() {
      const draw = generator(3)
      for (let i = 0; i < 32; i++) {
        const title = label(draw)
        const { response } = yield* exchange(
          Request.setUrlParams(get, { title }),
          (call) => Response.json({ value: call.url.searchParams.get("title") })
        )
        expect(yield* response.json).toEqual({ value: title })
      }
    }))
)
it.effect(
  "property: bounded streamed bytes match slicing the original file across arbitrary chunk boundaries, seed " + seed,
  () =>
    host(Effect.gen(function*() {
      const { fs, file } = yield* workspace
      const draw = generator(4)
      for (let i = 0; i < 36; i++) {
        const data = Uint8Array.from({ length: 1 + draw(256) }, () => draw(256))
        const offset = draw(data.length + 8), bytesToRead = 1 + draw(256), chunkSize = 1 + draw(64)
        yield* fs.writeFile(file("image"), data)
        const chunks = yield* Stream.runCollect(fs.stream(file("image"), { offset, bytesToRead, chunkSize }))
        expect(chunks.flatMap((chunk) => [...chunk])).toEqual([...data.slice(offset, offset + bytesToRead)])
      }
    }))
)
