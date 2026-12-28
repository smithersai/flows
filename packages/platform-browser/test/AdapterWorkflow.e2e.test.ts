import { expect, it } from "@effect/vitest"
import { Effect, FileSystem, Path, Stream } from "effect"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import * as node from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BrowserServices } from "../src/index.ts"
import { collect, decode, encode } from "./AdapterFixtures.ts"
import { output, request } from "./AdapterInterpreter.ts"

// The page supplies the interpreter. This one only renders a local document
// through the same filesystem slice the BrowserServices layer was handed.
function workflow<E>(title: string, body: (root: string) => Effect.Effect<void, E, BrowserServices.BrowserServices>) {
  it.effect(title, () =>
    Effect.scoped(Effect.gen(function*() {
      const root = yield* Effect.acquireRelease(
        Effect.promise(() => node.mkdtemp(join(tmpdir(), "flows-tab-"))),
        (path) => Effect.promise(() => node.rm(path, { recursive: true, force: true }))
      )
      const layer = BrowserServices.layer({
        fs: node,
        bash: {
          run: async (_, options) => {
            const dir = options?.cwd ?? root
            const text = await node.readFile(join(dir, "draft.txt"), "utf8")
            const rendered = (options?.env?.["LABEL"] ?? "") + text.toUpperCase()
            await node.writeFile(join(dir, "report.txt"), rendered)
            return output(rendered, "rendered\n")
          }
        }
      })
      yield* Effect.provide(body(root), layer)
    })))
}

workflow(
  "a document written through FileSystem can be rendered in its own folder and streamed back",
  (root) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner
      const cwd = path.join(root, "notes 1")
      yield* fs.makeDirectory(cwd)
      yield* fs.writeFileString(path.join(cwd, "draft.txt"), "café\n")
      const result = yield* spawner.string(request({ cwd, env: { LABEL: "Report: " } }))
      const report = path.join(cwd, "report.txt")
      expect(result).toBe("Report: CAFÉ\n")
      expect(yield* collect(fs.stream(report, { chunkSize: 2 }))).toEqual(encode(result))
      expect(Number((yield* fs.stat(report)).size)).toBe(encode(result).byteLength)
    })
)

workflow(
  "the same prepared render sees appends and replacement writes on a shared mount",
  (root) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner
      const draft = join(root, "draft.txt")
      const run = spawner.lines(request({ cwd: root }))
      yield* fs.writeFileString(draft, "alpha\n")
      expect(yield* run).toEqual(["ALPHA"])
      yield* fs.writeFileString(draft, "beta\n", { flag: "a" })
      expect(yield* run).toEqual(["ALPHA", "BETA"])
      yield* fs.writeFileString(draft, "last\n")
      expect(yield* run).toEqual(["LAST"])
      expect(yield* fs.readFileString(join(root, "report.txt"))).toBe("LAST\n")
    })
)

workflow(
  "failed rendering of a missing document leaves no output and permits recovery",
  (root) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner
      const run = spawner.string(request({ cwd: root }))
      expect((yield* Effect.flip(run)).reason).toMatchObject({ method: "spawn", module: "ChildProcess" })
      expect(yield* fs.exists(join(root, "report.txt"))).toBe(false)
      yield* fs.writeFileString(join(root, "draft.txt"), "ready")
      expect(yield* run).toBe("READY")
    })
)

workflow(
  "same-named documents in distinct folders remain independent across concurrent requests",
  (root) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner
      const outputs = yield* Effect.forEach(["left", "right"], (name) =>
        Effect.gen(function*() {
          const cwd = join(root, name)
          yield* fs.makeDirectory(cwd)
          yield* fs.writeFileString(join(cwd, "draft.txt"), name)
          yield* spawner.exitCode(request({ cwd }))
          return yield* fs.readFileString(join(cwd, "report.txt"))
        }), { concurrency: 2 })
      expect(outputs).toEqual(["LEFT", "RIGHT"])
      expect(yield* fs.exists(join(root, "report.txt"))).toBe(false)
    })
)

workflow(
  "a stream range can be saved as a new binary file without changing the source",
  (root) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const from = join(root, "source.bin"), to = join(root, "selection.bin")
      const source = Uint8Array.from({ length: 257 }, (_, i) => i % 256)
      yield* fs.writeFile(from, source)
      const slice = yield* collect(fs.stream(from, { offset: 19, bytesToRead: 171, chunkSize: 11 }))
      yield* fs.writeFile(to, slice)
      const selection = yield* fs.readFile(to)
      const original = yield* fs.readFile(from)
      expect(selection.byteLength).toBe(171)
      expect(original.byteLength).toBe(257)
      expect(Uint8Array.from(selection)).toEqual(source.slice(19, 190))
      expect(Uint8Array.from(original)).toEqual(source)
    })
)

workflow("a replayed stream reopens a document after deletion and recreation", (root) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const file = join(root, "notes")
    const replay = collect(fs.stream(file, { offset: 2, chunkSize: 1 }))
    yield* fs.writeFileString(file, "1:first")
    expect(decode(yield* replay)).toBe("first")
    yield* fs.remove(file)
    expect((yield* Effect.flip(replay)).reason._tag).toBe("NotFound")
    yield* fs.writeFileString(file, "2:second")
    expect(decode(yield* replay)).toBe("second")
  }))

workflow(
  "partial consumption releases the file before the surrounding directory is removed",
  (root) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = join(root, "reports")
      yield* fs.makeDirectory(dir)
      yield* fs.writeFileString(join(dir, "part"), "abcdef")
      const prefix = yield* collect(fs.stream(join(dir, "part"), { chunkSize: 2 }).pipe(Stream.take(1)))
      expect(decode(prefix)).toBe("ab")
      yield* fs.remove(dir, { recursive: true })
      expect(yield* fs.readDirectory(root)).toEqual([])
    })
)
