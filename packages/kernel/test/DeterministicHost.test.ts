import { expect, it } from "@effect/vitest"
import * as Browser from "@smthrs/platform-browser/BrowserFileSystem"
import { Clock, Effect, FileSystem, Option, Random, Stream } from "effect"
import { TestClock } from "effect/testing"
import * as ChildProcess from "effect/unstable/process/ChildProcess"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import * as Host from "../src/test/TestHost.ts"

const memory = (files?: Record<string, string>) => Browser.make(Host.makeMemoryFs(files))
const encode = (value: string) => new TextEncoder().encode(value)
const draw = Effect.gen(function*() {
  const r = yield* Random.Random
  return [r.nextDoubleUnsafe(), r.nextDoubleUnsafe()] as const
})
it.effect("the initial root remains listable after the last file is removed", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a": "x" })
    yield* fs.remove("/a")
    expect(yield* fs.readDirectory("/")).toEqual([])
    expect((yield* fs.stat("/")).type).toBe("Directory")
  })))

it.effect("creating a nested file through a relative name materializes every ancestor", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory()
    yield* fs.writeFile("out/data/item", encode("ok"))
    expect(yield* fs.readDirectory("/out")).toEqual(["data"])
    expect(yield* fs.readDirectory("/out/data")).toEqual(["item"])
    expect(yield* fs.readFile("/out/data/item")).toEqual(encode("ok"))
  })))

it.effect("overwriting with fewer bytes truncates the previous value and updates stat", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a": "previous" })
    yield* fs.writeFile("/a", encode("now"))
    expect(yield* fs.readFile("/a")).toEqual(encode("now"))
    expect(Number((yield* fs.stat("/a")).size)).toBe(3)
  })))

it.effect("emptying a file preserves membership and produces no stream chunks", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a": "before" })
    yield* fs.writeFile("/a", new Uint8Array())
    expect(yield* fs.exists("/a")).toBe(true)
    expect(Array.from(yield* Stream.runCollect(fs.stream("/a")))).toEqual([])
  })))

it.effect("overwrites through normalized aliases retain one directory entry", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/d/a": "first" })
    yield* fs.writeFile("d/./a", encode("next"))
    expect(yield* fs.readDirectory("/d")).toEqual(["a"])
    expect(yield* fs.readFile("/d/a")).toEqual(encode("next"))
  })))

it.effect("seeding multiple normalized keys chooses the final fixture value", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/d/a": "x", "d//a": "y" })
    expect(yield* fs.readFile("/d/a")).toEqual(encode("y"))
    expect(yield* fs.readDirectory("/d")).toEqual(["a"])
  })))

it.effect("recursive mkdir on an existing directory retains its children", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a/b/file": "contents" })
    yield* fs.makeDirectory("/a/b", { recursive: true })
    expect(yield* fs.readFile("/a/b/file")).toEqual(encode("contents"))
  })))

it.effect("deleting a directory does not remove similarly named siblings", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a/b": "x", "/ab/b": "y", "/a.txt": "z" })
    yield* fs.remove("/a", { recursive: true })
    expect(yield* fs.readDirectory("/")).toEqual(["a.txt", "ab"])
    expect(yield* fs.readFile("/ab/b")).toEqual(encode("y"))
  })))

it.effect("removing a subtree and recreating it leaves no stale descendants", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a/b/c": "first" })
    yield* fs.remove("/a", { recursive: true })
    yield* fs.makeDirectory("/a", { recursive: true })
    expect(yield* fs.readDirectory("/a")).toEqual([])
    expect(yield* fs.exists("/a/b/c")).toBe(false)
  })))

it.effect("removing a leaf leaves its now-empty parent directory accessible", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a/b": "x" })
    yield* fs.remove("/a/b")
    expect(yield* fs.readDirectory("/a")).toEqual([])
    expect(yield* fs.readDirectory("/")).toEqual(["a"])
  })))

it.effect("an earlier listing remains a snapshot as children are added", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a/b": "x" })
    const list = fs.readDirectory("/a")
    const before = yield* list
    yield* fs.writeFile("/a/a", encode("a"))
    expect(before).toEqual(["b"])
    expect(yield* list).toEqual(["a", "b"])
  })))

it.effect("the same read operation observes replacement and removal", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a": "x" })
    const read = fs.readFile("/a")
    expect(yield* read).toEqual(encode("x"))
    yield* fs.writeFile("/a", encode("y"))
    expect(yield* read).toEqual(encode("y"))
    yield* fs.remove("/a")
    expect(yield* Effect.flip(read)).toMatchObject({ reason: { _tag: "NotFound" } })
  })))

it.effect("separate mounts using the same seed do not share mutations", () =>
  Effect.scoped(Effect.gen(function*() {
    const files = { "/a": "original" }
    const left = memory(files)
    const right = memory(files)
    yield* left.remove("/a")
    expect(yield* right.readFile("/a")).toEqual(encode("original"))
    expect(yield* left.exists("/a")).toBe(false)
  })))

it.effect("two adapters sharing a single mount observe the same edits", () =>
  Effect.scoped(Effect.gen(function*() {
    const mount = Host.makeMemoryFs()
    const writer = Browser.make(mount)
    const reader = Browser.make(mount)
    yield* writer.writeFile("/a", encode("first"))
    expect(yield* reader.exists("/a")).toBe(true)
    yield* reader.remove("/a")
    expect(yield* writer.exists("/a")).toBe(false)
  })))

it.effect("binary files remain byte-exact through partial stream reads", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory()
    yield* fs.writeFile("/a", Uint8Array.of(0, 255, 128, 0, 1, 2))
    const chunks = yield* Stream.runCollect(fs.stream("/a", { offset: 1, bytesToRead: 4, chunkSize: 3 }))
    expect(Array.from(chunks, (x) => Array.from(x))).toEqual([[255, 128, 0], [1]])
  })))

it.effect("file sizes and positioned reads use UTF-8 byte positions", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a": "A🙂B" })
    expect(Number((yield* fs.stat("/a")).size)).toBe(6)
    const chunks = yield* Stream.runCollect(fs.stream("/a", { offset: 1, bytesToRead: 4, chunkSize: 1 }))
    expect(Array.from(chunks).flatMap((x) => Array.from(x))).toEqual([...encode("🙂")])
  })))

it.effect("a repeated stream opens a fresh view of the file", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a": "one" })
    const stream = fs.stream("/a")
    expect(Array.from(yield* Stream.runCollect(stream))).toEqual([encode("one")])
    yield* fs.writeFile("/a", encode("two"))
    expect(Array.from(yield* Stream.runCollect(stream))).toEqual([encode("two")])
  })))

it.effect("an exact multiple of the chunk size ends without an extra empty chunk", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory({ "/a": "123456" })
    const chunks = yield* Stream.runCollect(fs.stream("/a", { chunkSize: 2 }))
    expect(Array.from(chunks, (x) => x.length)).toEqual([2, 2, 2])
  })))

it.effect("a write after advancing virtual time retains deterministic epoch metadata", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory()
    yield* TestClock.adjust(4000)
    yield* fs.writeFile("/v", encode("abc"))
    expect(Option.getOrThrow((yield* fs.stat("/v")).mtime)).toEqual(new Date(0))
  })))

it.effect("concurrent writes into one missing parent preserve each child", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = memory()
    yield* Effect.forEach(["z", "b", "a"], (name) => fs.writeFile("/data/" + name, encode(name)), { concurrency: 3 })
    expect(yield* fs.readDirectory("/data")).toEqual(["a", "b", "z"])
  })))

it.effect("the default seed matches the explicit documented seed", () =>
  Effect.scoped(Effect.gen(function*() {
    expect(yield* draw.pipe(Effect.provide(Host.layerSeededRandom()))).toEqual(
      yield* draw.pipe(Effect.provide(Host.layerSeededRandom(42)))
    )
  })))

it.effect("the integer draw and floating draw share one generator position", () =>
  Effect.scoped(Effect.gen(function*() {
    const ints = Effect.gen(function*() {
      const r = yield* Random.Random
      return [r.nextIntUnsafe(), r.nextDoubleUnsafe()]
    })
    const [x, y] = yield* draw.pipe(Effect.provide(Host.layerSeededRandom(0)))
    expect(yield* ints.pipe(Effect.provide(Host.layerSeededRandom(0)))).toEqual([
      Math.floor(x * Number.MAX_SAFE_INTEGER),
      y
    ])
  })))

it.effect("an inner random provider restores the outer sequence on exit", () =>
  Effect.scoped(Effect.gen(function*() {
    const expected = yield* draw.pipe(Effect.provide(Host.layerSeededRandom(12)))
    const actual = yield* Effect.gen(function*() {
      const r = yield* Random.Random
      const first = r.nextDoubleUnsafe()
      yield* draw.pipe(Effect.provide(Host.layerSeededRandom(1)))
      return [first, (yield* Random.Random).nextDoubleUnsafe()]
    }).pipe(Effect.provide(Host.layerSeededRandom(12)))
    expect(actual).toEqual(expected)
  })))

it.effect("the bundle uses the injected seed consistently with the standalone random layer", () =>
  Effect.scoped(Effect.gen(function*() {
    const expected = yield* draw.pipe(Effect.provide(Host.layerSeededRandom(203)))
    expect(yield* draw.pipe(Effect.provide(Host.layer({ seed: 203 })))).toEqual(expected)
  })))

it.effect("isolated host bundles with identical file names retain their own fixture data", () =>
  Effect.scoped(Effect.gen(function*() {
    const read = Effect.gen(function*() {
      return yield* (yield* FileSystem.FileSystem).readFile("/file")
    })
    const results = yield* Effect.all(
      ["left", "right"].map((label) => read.pipe(Effect.provide(Host.layer({ files: { "/file": label } })))),
      { concurrency: 2 }
    )
    expect(results).toEqual([encode("left"), encode("right")])
  })))

it.effect("a fresh bundle starts its clock independently of an earlier bundle", () =>
  Effect.scoped(Effect.gen(function*() {
    const advanced = yield* Effect.gen(function*() {
      yield* TestClock.adjust(4000)
      return yield* Clock.currentTimeMillis
    }).pipe(Effect.provide(Host.layer()))
    expect(advanced).toBe(4000)
    expect(yield* Clock.currentTimeMillis.pipe(Effect.provide(Host.layer()))).toBe(0)
  })))

it.effect("scripted output preserves multiline text and a nonzero exit code", () =>
  Effect.scoped(Effect.gen(function*() {
    const program = Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner
      const command = ChildProcess.make("report")
      expect(yield* spawner.string(command)).toBe("A\nB\n")
      expect(yield* spawner.exitCode(command)).toBe(5)
    })
    yield* program.pipe(Effect.provide(Host.layer({ commands: { report: { stdout: "A\nB\n", exitCode: 5 } } })))
  })))

it.effect("the fixture lookup distinguishes separate arguments from a single label", () =>
  Effect.scoped(Effect.gen(function*() {
    const program = Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner
      expect(yield* spawner.string(ChildProcess.make("show", ["two words"]))).toBe("one")
      expect(yield* spawner.string(ChildProcess.make("show", ["two", "words"]))).toBe("two")
    })
    yield* program.pipe(
      Effect.provide(
        Host.layer({ commands: { "show 'two words'": { stdout: "one" }, "show two words": { stdout: "two" } } })
      )
    )
  })))

it.effect("an empty argument participates in scripted command selection", () =>
  Effect.scoped(Effect.gen(function*() {
    const program = Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner
      expect(yield* spawner.string(ChildProcess.make("select", [""]))).toBe("explicit")
      expect(yield* spawner.string(ChildProcess.make("select"))).toBe("default")
    })
    yield* program.pipe(
      Effect.provide(Host.layer({ commands: { "select ''": { stdout: "explicit" }, select: { stdout: "default" } } }))
    )
  })))

it.effect("scripted responses are reusable and do not consume a neighboring fixture", () =>
  Effect.scoped(Effect.gen(function*() {
    const interpreter = Host.makeStubBash({ first: { stdout: "value" }, second: { stderr: "warning" } })
    const answers = yield* Effect.promise(() =>
      Promise.all(["first", "second", "first"].map((line) => interpreter.run(line)))
    )
    expect(answers).toEqual([{ stdout: "value", stderr: "", exitCode: 0 }, {
      stdout: "",
      stderr: "warning",
      exitCode: 0
    }, { stdout: "value", stderr: "", exitCode: 0 }])
  })))
