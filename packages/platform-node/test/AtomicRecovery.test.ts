import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as native from "node:fs"
import { tree } from "./NodeTree.ts"
it.live("a byte-read miss carries the atomic method and original absolute path", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(fs.readFile(file))
      expect(failure.reason).toMatchObject({
        _tag: "NotFound",
        module: "AtomicFileSystem",
        method: "readFile",
        pathOrDescriptor: file
      })
    })
  ))

it.live("an invalid text encoding cannot mask a missing file", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(fs.readFileString(file, "not-an-encoding"))
      expect(failure.reason).toMatchObject({ _tag: "NotFound", method: "readFileString" })
    })
  ))

it.live("a failed text decode leaves the bytes available for a valid retry", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("data", "unchanged")
      expect((yield* Effect.flip(fs.readFileString(path, "not-an-encoding"))).reason._tag).toBe("BadArgument")
      expect(yield* fs.readFileString(path, "utf-8")).toBe("unchanged")
    })
  ))

it.live("a missing read can be retried using the original effect after publication", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const read = fs.readFileString(file)
      expect((yield* Effect.flip(read)).reason._tag).toBe("NotFound")
      native.writeFileSync(file, "now available")
      expect(yield* read).toBe("now available")
    })
  ))

it.live("a failed nested write neither creates missing parents nor leaves a partial file", () =>
  tree(({ fs, at }) =>
    Effect.gen(function*() {
      const child = at("parent/item")
      const write = fs.writeFile(child, Uint8Array.of(1))
      expect((yield* Effect.flip(write)).reason._tag).toBe("NotFound")
      expect(native.existsSync(at("parent"))).toBe(false)
      native.mkdirSync(at("parent"))
      yield* write
      expect([...native.readFileSync(child)]).toEqual([1])
    })
  ))

it.live("a read-only write failure leaves the original contents unchanged", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("data", "stable")
      const result = yield* Effect.flip(fs.writeFile(path, Uint8Array.of(2), { flag: "r" }))
      expect(result.reason).toMatchObject({ _tag: "Unknown", method: "writeFile" })
      expect(native.readFileSync(path, "utf8")).toBe("stable")
    })
  ))

it.live("an exclusive binary write can be reused after the previous generation is removed", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const create = fs.writeFile(file, Uint8Array.of(0, 255), { flag: "wx" })
      yield* create
      expect((yield* Effect.flip(create)).reason._tag).toBe("AlreadyExists")
      native.unlinkSync(file)
      yield* create
      expect([...native.readFileSync(file)]).toEqual([0, 255])
    })
  ))

it.live("competing exclusive creators agree on the single published payload", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const values = ["alpha", "beta", "gamma"]
      const outcomes = yield* Effect.forEach(values, (value) =>
        Effect.result(fs.writeFileString(file, value, { flag: "wx" })), { concurrency: 3 })
      expect(outcomes.filter((result) =>
        result._tag === "Success"
      )).toHaveLength(1)
      for (const result of outcomes) {
        if (result._tag === "Failure") expect(result.failure.reason._tag).toBe("AlreadyExists")
      }
      expect(native.readFileSync(file, "utf8")).toBe(values[outcomes.findIndex((x) => x._tag === "Success")])
    })
  ))

it.live("concurrent short append records are each retained once", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const records = ["a", "b", "c", "d"]
      yield* Effect.forEach(records, (value) => fs.writeFileString(file, value + "\n", { flag: "a" }), {
        concurrency: 4
      })
      expect(native.readFileSync(file, "utf8").trim().split("\n").sort()).toEqual(records)
    })
  ))

it.live("two moves of one source leave exactly one destination", () =>
  tree(({ fs, seed, at, root }) =>
    Effect.gen(function*() {
      const source = seed("item", "contents")
      const names = ["one", "two"]
      const outcomes = yield* Effect.forEach(names, (name) => Effect.result(fs.rename(source, at(name))), {
        concurrency: 2
      })
      expect(outcomes.filter((x) => x._tag === "Success")).toHaveLength(1)
      const winner = names[outcomes.findIndex((x) => x._tag === "Success")]!
      expect(native.readdirSync(root)).toEqual([winner])
      expect(native.readFileSync(at(winner), "utf8")).toBe("contents")
    })
  ))

it.live("renaming a file onto a directory returns BadResource and preserves both entries", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      const source = seed("draft", "new")
      native.mkdirSync(at("published"))
      const failure = yield* Effect.flip(fs.rename(source, at("published")))
      expect(failure.reason).toMatchObject({ _tag: "BadResource", method: "rename", pathOrDescriptor: source })
      expect(native.readFileSync(source, "utf8")).toBe("new")
      expect(native.statSync(at("published")).isDirectory()).toBe(true)
    })
  ))

it.live("a write to a directory can be retried after the directory is removed", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      native.mkdirSync(file)
      const write = fs.writeFileString(file, "data")
      expect((yield* Effect.flip(write)).reason._tag).toBe("BadResource")
      native.rmdirSync(file)
      yield* write
      expect(native.readFileSync(file, "utf8")).toBe("data")
    })
  ))

it.live("a regular file used as a directory component yields a resource error", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      const parent = seed("parent", "value")
      const failure = yield* Effect.flip(fs.readDirectory(at("parent/nested")))
      expect(failure.reason).toMatchObject({ _tag: "BadResource", method: "readDirectory" })
      expect(native.readFileSync(parent, "utf8")).toBe("value")
    })
  ))

it.live("a stat request distinguishes a deleted file from a newly created directory", () =>
  tree(({ fs, seed, file }) =>
    Effect.gen(function*() {
      seed("data", "contents")
      const inspect = fs.stat(file)
      native.unlinkSync(file)
      expect((yield* Effect.flip(inspect)).reason._tag).toBe("NotFound")
      native.mkdirSync(file)
      expect((yield* inspect).type).toBe("Directory")
    })
  ))

it.live("a read failure does not cancel a successful peer when collected as results", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      const one = seed("one", "success")
      const [hit, miss] = yield* Effect.all([
        Effect.result(fs.readFileString(one)),
        Effect.result(fs.readFileString(at("missing")))
      ], { concurrency: 2 })
      expect(hit).toMatchObject({ _tag: "Success", success: "success" })
      expect(miss).toMatchObject({ _tag: "Failure", failure: { reason: { _tag: "NotFound" } } })
    })
  ))
