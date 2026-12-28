import { expect, it } from "@effect/vitest"
import { Effect, type Scope, Stream } from "effect"
import { host, workspace } from "./HostFixtures.ts"

function document<E>(
  name: string,
  body: (mount: Effect.Success<typeof workspace>) => Effect.Effect<void, E, Scope.Scope>
) {
  it.effect(name, () => host(Effect.flatMap(workspace, body)))
}

document("the allocated directory is absolute and ready to list", ({ fs, path, root }) =>
  Effect.gen(function*() {
    expect(path.isAbsolute(root)).toBe(true)
    expect(yield* fs.readDirectory(root)).toEqual([])
    expect((yield* fs.stat(root)).type).toBe("Directory")
  }))
document("recursive creation accepts repeated parent directories", ({ fs, file }) =>
  Effect.gen(function*() {
    const mkdir = fs.makeDirectory(file("draft", "images"), { recursive: true })
    yield* mkdir
    yield* mkdir
    expect(yield* fs.readDirectory(file("draft"))).toEqual(["images"])
  }))
document(
  "failed writes to absent folders leave no partial parent tree",
  ({ fs, file, root }) =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(fs.writeFileString(file("new", "draft"), "one"))
      expect(error.reason._tag).toBe("NotFound")
      expect(yield* fs.readDirectory(root)).toEqual([])
    })
)
document("replaying the original write after creating its folder recovers", ({ fs, file }) =>
  Effect.gen(function*() {
    const write = fs.writeFileString(file("notes", "1"), "one")
    yield* Effect.flip(write)
    yield* fs.makeDirectory(file("notes"))
    yield* write
    expect(yield* fs.readFileString(file("notes", "1"))).toBe("one")
  }))
document("an exclusive save conflict keeps the older contents", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("doc"), "first")
    const failure = yield* Effect.flip(fs.writeFileString(file("doc"), "second", { flag: "wx" }))
    expect(failure.reason._tag).toBe("AlreadyExists")
    expect(yield* fs.readFileString(file("doc"))).toBe("first")
  }))
document("a replacement write discards the previous suffix", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("doc"), "initial draft")
    yield* fs.writeFileString(file("doc"), "new")
    expect(yield* fs.readFileString(file("doc"))).toBe("new")
  }))
document("a reusable append effect extends a log in execution order", ({ fs, file }) =>
  Effect.gen(function*() {
    const append = fs.writeFileString(file("log"), "β\n", { flag: "a" })
    yield* append
    yield* fs.writeFileString(file("log"), "γ\n", { flag: "a" })
    yield* append
    expect(yield* fs.readFileString(file("log"))).toBe("β\nγ\nβ\n")
  }))
document(
  "a UTF-8 document reports byte size independently of JavaScript string length",
  ({ fs, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFileString(file("doc"), "π🌲")
      expect((yield* fs.stat(file("doc"))).size).toBe(6n)
    })
)
document("a binary subarray write excludes adjacent page data", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFile(file("bin"), Uint8Array.of(9, 0, 128, 255, 9).subarray(1, 4))
    expect([...(yield* fs.readFile(file("bin")))]).toEqual([0, 128, 255])
  }))
document("empty contents differ from an absent file", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("blank"), "")
    expect(yield* fs.exists(file("blank"))).toBe(true)
    expect(yield* fs.readFileString(file("blank"))).toBe("")
    expect(yield* fs.exists(file("absent"))).toBe(false)
  }))
document("a prepared read resolves the latest version after a rename", ({ fs, file }) =>
  Effect.gen(function*() {
    const read = fs.readFileString(file("current"))
    yield* fs.writeFileString(file("current"), "old")
    expect(yield* read).toBe("old")
    yield* fs.writeFileString(file("staging"), "new")
    yield* fs.rename(file("staging"), file("current"))
    expect(yield* read).toBe("new")
    expect(yield* fs.exists(file("staging"))).toBe(false)
  }))
document("renaming a directory relocates its complete document hierarchy", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.makeDirectory(file("draft", "src"), { recursive: true })
    yield* fs.writeFileString(file("draft", "src", "index"), "data")
    yield* fs.rename(file("draft"), file("published"))
    expect(yield* fs.readFileString(file("published", "src", "index"))).toBe("data")
    expect(yield* fs.exists(file("draft"))).toBe(false)
  }))
document("a failed rename does not replace its destination", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("published"), "keep")
    expect((yield* Effect.flip(fs.rename(file("missing"), file("published")))).reason._tag).toBe("NotFound")
    expect(yield* fs.readFileString(file("published"))).toBe("keep")
  }))
document("copyFile snapshots contents before subsequent edits", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("draft"), "1")
    yield* fs.copyFile(file("draft"), file("backup"))
    yield* fs.writeFileString(file("draft"), "2")
    expect(yield* fs.readFileString(file("backup"))).toBe("1")
  }))
document("a recursive copy retains empty directories and nested files", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.makeDirectory(file("draft", "empty"), { recursive: true })
    yield* fs.writeFileString(file("draft", "doc"), "v1")
    yield* fs.copy(file("draft"), file("backup"))
    expect(yield* fs.readDirectory(file("backup", "empty"))).toEqual([])
    expect(yield* fs.readFileString(file("backup", "doc"))).toBe("v1")
  }))
document(
  "recursive listings return relative paths rooted at the requested folder",
  ({ fs, file, path, root }) =>
    Effect.gen(function*() {
      yield* fs.makeDirectory(file("folder"))
      yield* fs.writeFileString(file("folder", "a"), "a")
      expect((yield* fs.readDirectory(root, { recursive: true })).sort()).toEqual(["folder", path.join("folder", "a")])
    })
)
document(
  "the default listing includes dot files and omits deeper descendants",
  ({ fs, file, root }) =>
    Effect.gen(function*() {
      yield* fs.makeDirectory(file("nested"))
      yield* fs.writeFileString(file("nested", "draft"), "one")
      yield* fs.writeFileString(file(".index"), "index")
      expect((yield* fs.readDirectory(root)).sort()).toEqual([".index", "nested"])
    })
)
document(
  "concurrent writes to identically named documents in different folders stay independent",
  ({ fs, file }) =>
    Effect.gen(function*() {
      const docs = yield* Effect.forEach(["one", "two"], (dir) =>
        Effect.gen(function*() {
          yield* fs.makeDirectory(file(dir))
          yield* fs.writeFileString(file(dir, "doc"), dir)
          return yield* fs.readFileString(file(dir, "doc"))
        }), { concurrency: 2 })
      expect(docs).toEqual(["one", "two"])
    })
)
document("recursive removal deletes just the chosen subtree", ({ fs, file, root }) =>
  Effect.gen(function*() {
    yield* fs.makeDirectory(file("out", "tmp"), { recursive: true })
    yield* fs.writeFileString(file("out", "tmp", "doc"), "stale")
    yield* fs.writeFileString(file("out.log"), "done")
    yield* fs.remove(file("out"), { recursive: true })
    expect(yield* fs.readDirectory(root)).toEqual(["out.log"])
  }))
document("force turns repeated cleanup into an idempotent action", ({ fs, file }) =>
  Effect.gen(function*() {
    const cleanup = fs.remove(file("temp"), { force: true })
    yield* fs.writeFileString(file("temp"), "temporary")
    yield* cleanup
    yield* cleanup
    expect(yield* fs.exists(file("temp"))).toBe(false)
  }))
document("a shrinking truncate retains just the requested byte prefix", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("doc"), "abcde")
    yield* fs.truncate(file("doc"), 3)
    expect(yield* fs.readFileString(file("doc"))).toBe("abc")
  }))
document("a growing truncate fills the new suffix with zeroes", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFile(file("doc"), Uint8Array.of(7))
    yield* fs.truncate(file("doc"), 4)
    expect([...(yield* fs.readFile(file("doc")))]).toEqual([7, 0, 0, 0])
  }))
document(
  "a nested scoped directory removes its children before the parent scope exits",
  ({ fs, root, path }) =>
    Effect.gen(function*() {
      const nested = yield* Effect.scoped(Effect.gen(function*() {
        const dir = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "draft-" })
        yield* fs.writeFileString(path.join(dir, "content"), "temp")
        expect(path.dirname(dir)).toBe(root)
        return dir
      }))
      expect(yield* fs.exists(nested)).toBe(false)
      expect(yield* fs.exists(root)).toBe(true)
    })
)
document("temporary files with the same prefix have separate lifetimes", ({ fs, root }) =>
  Effect.gen(function*() {
    const temp = fs.makeTempFileScoped({ directory: root, prefix: "part-" })
    const outer = yield* temp
    const inner = yield* Effect.scoped(temp)
    expect(outer).not.toBe(inner)
    expect(yield* fs.exists(inner)).toBe(false)
    expect(yield* fs.exists(outer)).toBe(true)
  }))
document("a byte range stops before unrelated trailing bytes", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("doc"), "ab12345cd")
    const chunks = yield* Stream.runCollect(fs.stream(file("doc"), { offset: 2, bytesToRead: 5, chunkSize: 2 }))
    expect(chunks.flatMap((chunk) => [...chunk])).toEqual([49, 50, 51, 52, 53])
  }))
document("a range extending beyond EOF returns the available suffix only", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("doc"), "123")
    const chunks = yield* Stream.runCollect(fs.stream(file("doc"), { offset: 2, bytesToRead: 9 }))
    expect(chunks.flatMap((chunk) => [...chunk])).toEqual([51])
  }))
document("a file stream is replayable after its source has been replaced", ({ fs, file }) =>
  Effect.gen(function*() {
    const stream = fs.stream(file("doc"))
    yield* fs.writeFileString(file("doc"), "1")
    expect((yield* Stream.runCollect(stream))[0]![0]).toBe(49)
    yield* fs.writeFileString(file("doc"), "2")
    expect((yield* Stream.runCollect(stream))[0]![0]).toBe(50)
  }))
document(
  "reading a missing stream fails when consumed and succeeds after creation",
  ({ fs, file }) =>
    Effect.gen(function*() {
      const consume = Stream.runCollect(fs.stream(file("doc")))
      expect((yield* Effect.flip(consume)).reason._tag).toBe("NotFound")
      yield* fs.writeFileString(file("doc"), "created")
      expect((yield* consume)[0]!.byteLength).toBe(7)
    })
)
document("an empty file produces no stream chunks", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* fs.writeFileString(file("doc"), "")
    expect(yield* Stream.runCollect(fs.stream(file("doc")))).toEqual([])
  }))
document("a stream sink joins bytes across UTF-8 character boundaries", ({ fs, file }) =>
  Effect.gen(function*() {
    yield* Stream.run(Stream.fromArray([Uint8Array.of(0xce), Uint8Array.of(0xbb, 10)]), fs.sink(file("doc")))
    expect(yield* fs.readFileString(file("doc"))).toBe("λ\n")
  }))
