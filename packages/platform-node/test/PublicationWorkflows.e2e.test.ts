import { expect, it } from "@effect/vitest"
import { Effect, FileSystem } from "effect"
import * as native from "node:fs"
import { guarded, hostTree } from "./NodeTree.ts"
it.live("stage a release tree, publish it and reopen from a fresh service", () =>
  hostTree(({ fs, raw, root, at, path }) =>
    Effect.gen(function*() {
      const staging = at("staging")
      const release = at("releases/build-1")
      yield* fs.makeDirectory(at("releases"))
      yield* fs.makeDirectory(at("staging/assets"), { recursive: true })
      yield* raw.writeFileString(path.join(staging, "index.txt"), "assets/body.txt")
      yield* fs.writeFileString(path.join(staging, "assets/body.txt"), "published")
      yield* fs.rename(staging, release)
      const next = Effect.gen(function*() {
        const reader = yield* FileSystem.FileSystem
        const target = yield* reader.readFileString(path.join(release, "index.txt"))
        return yield* reader.readFileString(path.join(release, target))
      })
      expect(yield* next.pipe(Effect.provide(guarded(root)))).toBe("published")
      expect(native.existsSync(staging)).toBe(false)
    })
  ))

it.live("rotate a text log and resume appending under the original name", () =>
  hostTree(({ fs, raw, file, at }) =>
    Effect.gen(function*() {
      yield* fs.writeFileString(file, "line 1\n")
      yield* raw.writeFileString(file, "line 2\n", { flag: "a" })
      yield* fs.rename(file, at("previous"))
      yield* fs.writeFileString(file, "line 3\n", { flag: "a" })
      expect(yield* raw.readFileString(file)).toBe("line 3\n")
      expect(yield* fs.readFileString(at("previous"))).toBe("line 1\nline 2\n")
    })
  ))

it.live("a partially staged publication can resume from its on-disk checkpoint", () =>
  hostTree(({ fs, raw, root, at, file }) =>
    Effect.gen(function*() {
      const pending = at("pending")
      yield* fs.writeFileString(pending, "new state")
      yield* raw.writeFileString(file, "old state")
      const resume = Effect.gen(function*() {
        const s = yield* FileSystem.FileSystem
        if (yield* s.exists(pending)) yield* s.rename(pending, file)
        return yield* s.readFileString(file)
      })
      expect(yield* resume.pipe(Effect.provide(guarded(root)))).toBe("new state")
      expect(yield* resume.pipe(Effect.provide(guarded(root)))).toBe("new state")
      expect(native.readdirSync(root)).toEqual(["data"])
    })
  ))

it.live("a failed directory publication preserves the previous release until explicit rollback", () =>
  hostTree(({ fs, raw, at, seed }) =>
    Effect.gen(function*() {
      seed("live/current", "old")
      seed("next/current", "new")
      yield* fs.rename(at("live"), at("backup"))
      const outcome = yield* Effect.flip(fs.rename(at("not-ready"), at("live")))
      expect(outcome.reason._tag).toBe("NotFound")
      yield* fs.rename(at("backup"), at("live"))
      expect(yield* raw.readFileString(at("live/current"))).toBe("old")
      expect(yield* raw.readFileString(at("next/current"))).toBe("new")
    })
  ))

it.live("build a relative manifest from a filtered query and consume it through native host services", () =>
  hostTree(({ fs, raw, path, root, seed, file }) =>
    Effect.gen(function*() {
      seed("source/b.txt", "β")
      seed("source/a.txt", "α")
      seed("source/build/generated.txt", "skip")
      const inputs = yield* fs.glob("source/**/*.txt", { root, exclude: ["source/build/**"] })
      const names = inputs.map((item) => path.relative(root, item))
      yield* fs.writeFileString(file, names.join("\n"))
      const manifest = (yield* raw.readFileString(file)).split("\n")
      expect(manifest).toEqual(["source/a.txt", "source/b.txt"])
      expect(yield* Effect.forEach(manifest, (name) => fs.readFileString(path.join(root, name)))).toEqual(["α", "β"])
    })
  ))

it.live("merge independently staged worker outputs and remove the scratch tree", () =>
  hostTree(({ fs, raw, at, path, root, file }) =>
    Effect.gen(function*() {
      yield* Effect.forEach(["left", "right"], (name) =>
        Effect.gen(function*() {
          const dir = at("scratch/" + name)
          yield* fs.makeDirectory(dir, { recursive: true })
          yield* raw.writeFileString(path.join(dir, "part"), name)
        }), { concurrency: 2 })
      const inputs = yield* fs.glob("scratch/*/part", { root })
      const parts = yield* Effect.forEach(inputs, (p) => fs.readFileString(p))
      yield* fs.writeFileString(file, parts.join("+"))
      yield* fs.remove(at("scratch"), { recursive: true })
      expect(native.readdirSync(root)).toEqual(["data"])
      expect(native.readFileSync(file, "utf8")).toBe("left+right")
    })
  ))

it.live("an atomic reader sees a staged binary export after its writer handle closes", () =>
  hostTree(({ fs, raw, at, file }) =>
    Effect.gen(function*() {
      const data = Buffer.from([0, 255, 128, 0, 13, 10])
      const stage = at("stage")
      yield* Effect.scoped(Effect.gen(function*() {
        const handle = yield* raw.open(stage, { flag: "w" })
        yield* handle.writeAll(data.subarray(0, 3))
        yield* handle.writeAll(data.subarray(3))
        yield* handle.sync
      }))
      yield* fs.rename(stage, file)
      const info = yield* fs.stat(file)
      expect(info.size).toBe(BigInt(data.length))
      expect(Buffer.from(yield* fs.readFile(file))).toEqual(data)
    })
  ))
