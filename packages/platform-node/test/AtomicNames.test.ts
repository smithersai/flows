import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as native from "node:fs"
import { tree } from "./NodeTree.ts"
it.live("a nonrecursive mkdir can be retried after materializing its parent", () =>
  tree(({ fs, at }) =>
    Effect.gen(function*() {
      const child = at("one/two")
      expect((yield* Effect.flip(fs.makeDirectory(child))).reason._tag).toBe("NotFound")
      expect(native.existsSync(at("one"))).toBe(false)
      yield* fs.makeDirectory(at("one"))
      yield* fs.makeDirectory(child)
      expect(native.statSync(child).isDirectory()).toBe(true)
    })
  ))

it.live("recursive mkdir applies the creation mode to both new levels", () =>
  tree(({ fs, at }) =>
    Effect.gen(function*() {
      yield* fs.makeDirectory(at("outer/inner"), { recursive: true, mode: 0o750 })
      for (const name of ["outer", "outer/inner"]) {
        expect(native.statSync(at(name)).mode & 0o777).toBe(0o750 & ~process.umask())
      }
    })
  ))

it.live("recursive mkdir leaves existing parent metadata and children intact", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      const marker = seed("parent/marker", "keep")
      native.chmodSync(at("parent"), 0o700)
      yield* fs.makeDirectory(at("parent/added"), { recursive: true, mode: 0o755 })
      expect(native.statSync(at("parent")).mode & 0o777).toBe(0o700)
      expect(native.readFileSync(marker, "utf8")).toBe("keep")
    })
  ))

it.live("the recursive mkdir effect is idempotent when a child appears between calls", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      const create = fs.makeDirectory(at("a/b"), { recursive: true })
      yield* create
      const path = seed("a/b/file", "v")
      yield* create
      expect(native.readFileSync(path, "utf8")).toBe("v")
    })
  ))

it.live("concurrent sibling creation shares one new parent", () =>
  tree(({ fs, at }) =>
    Effect.gen(function*() {
      yield* Effect.all(["left", "right"].map((name) => fs.makeDirectory(at("out/" + name), { recursive: true })), {
        concurrency: 2
      })
      expect(native.readdirSync(at("out")).sort()).toEqual(["left", "right"])
    })
  ))

it.live("a shallow listing shows direct children including empty directories", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      seed("out/deep/item")
      native.mkdirSync(at("out/empty"))
      seed("out/top")
      expect(yield* fs.readDirectory(at("out"))).toEqual(["deep", "empty", "top"])
    })
  ))

it.live("a recursive listing is deterministic depth-first within the selected subtree", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      for (const name of ["sub/z", "sub/a/y", "sub/a/b/c", "outside"]) seed(name)
      expect(yield* fs.readDirectory(at("sub"), { recursive: true })).toEqual(["a", "a/b", "a/b/c", "a/y", "z"])
    })
  ))

it.live("names containing whitespace, quotes and newlines remain individual entries", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const names = ["a\"b", "c\nd", "two words", "x\ty"]
      for (const name of names) seed(name)
      expect(yield* fs.readDirectory(root)).toEqual([...names].sort())
    })
  ))

it.live("an earlier directory listing does not change after the same effect is rerun", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      seed("a")
      const list = fs.readDirectory(root)
      const before = yield* list
      seed("b")
      expect(yield* list).toEqual(["a", "b"])
      expect(before).toEqual(["a"])
    })
  ))

it.live("renaming a regular file replaces an existing destination in a different directory", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const from = seed("incoming/item", "complete")
      const to = seed("current/item", "old")
      yield* fs.rename(from, to)
      expect(native.existsSync(from)).toBe(false)
      expect(native.readFileSync(to, "utf8")).toBe("complete")
    })
  ))

it.live("renaming an entire directory moves its nested subtree", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      seed("old/sub/item", "record")
      yield* fs.rename(at("old"), at("new"))
      expect(native.readFileSync(at("new/sub/item"), "utf8")).toBe("record")
      expect(native.existsSync(at("old"))).toBe(false)
    })
  ))

it.live("a directory may replace an empty peer without losing its children", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      seed("staged/value", "new")
      native.mkdirSync(at("active"))
      yield* fs.rename(at("staged"), at("active"))
      expect(native.readdirSync(at("active"))).toEqual(["value"])
    })
  ))

it.live("a nonempty destination directory leaves both trees intact on failure", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      const x = seed("x/a", "first")
      const y = seed("y/b", "second")
      const failure = yield* Effect.flip(fs.rename(at("x"), at("y")))
      expect(failure.reason.method).toBe("rename")
      expect([native.readFileSync(x, "utf8"), native.readFileSync(y, "utf8")]).toEqual(["first", "second"])
    })
  ))

it.live("renaming a file onto itself retains its identity and contents", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("data", "stable")
      const inode = native.statSync(path).ino
      yield* fs.rename(path, path)
      expect(native.statSync(path).ino).toBe(inode)
      expect(native.readFileSync(path, "utf8")).toBe("stable")
    })
  ))

it.live("a missing destination directory leaves the source available for a retry", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      const path = seed("input", "save")
      const destination = at("ready/output")
      const move = fs.rename(path, destination)
      expect((yield* Effect.flip(move)).reason._tag).toBe("NotFound")
      expect(native.readFileSync(path, "utf8")).toBe("save")
      native.mkdirSync(at("ready"))
      yield* move
      expect(native.readFileSync(destination, "utf8")).toBe("save")
    })
  ))

it.live("renaming a missing source cannot truncate the destination", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      const to = seed("destination", "before")
      expect((yield* Effect.flip(fs.rename(at("missing"), to))).reason._tag).toBe("NotFound")
      expect(native.readFileSync(to, "utf8")).toBe("before")
    })
  ))

it.live("a replaced file keeps its source metadata instead of adopting destination permissions", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const source = seed("stage", "new")
      const dest = seed("dest", "old")
      native.chmodSync(source, 0o600)
      native.chmodSync(dest, 0o644)
      const inode = native.statSync(source).ino
      yield* fs.rename(source, dest)
      expect(native.statSync(dest).ino).toBe(inode)
      expect(native.statSync(dest).mode & 0o777).toBe(0o600)
    })
  ))

it.live("recursive removal of a file leaves the containing directory", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      const single = seed("parent/value", "x")
      yield* fs.remove(single, { recursive: true })
      expect(native.readdirSync(at("parent"))).toEqual([])
    })
  ))

it.live("nonrecursive removal succeeds for an empty directory", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      native.mkdirSync(file)
      yield* fs.remove(file)
      expect(native.existsSync(file)).toBe(false)
    })
  ))

it.live("force alone does not remove a nonempty directory", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      const child = seed("items/child", "v")
      expect((yield* Effect.flip(fs.remove(at("items"), { force: true }))).reason._tag).toBe("Unknown")
      expect(native.readFileSync(child, "utf8")).toBe("v")
    })
  ))

it.live("recursive removal leaves peers with a common prefix alone", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      seed("out/a/b")
      seed("out/a/c")
      const kept = seed("out-old/keep", "keep")
      yield* fs.remove(at("out"), { recursive: true })
      expect(native.existsSync(at("out"))).toBe(false)
      expect(native.readFileSync(kept, "utf8")).toBe("keep")
    })
  ))

it.live("a reused forced removal can clean multiple generations", () =>
  tree(({ fs, seed, at }) =>
    Effect.gen(function*() {
      const remove = fs.remove(at("cache"), { force: true, recursive: true })
      seed("cache/a")
      yield* remove
      yield* remove
      seed("cache/b")
      yield* remove
      expect(native.existsSync(at("cache"))).toBe(false)
    })
  ))

it.live("two removals of the same file yield a single winner", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("item")
      const results = yield* Effect.all([Effect.result(fs.remove(path)), Effect.result(fs.remove(path))], {
        concurrency: 2
      })
      expect(results.map((x) => x._tag).sort()).toEqual(["Failure", "Success"])
      expect(native.existsSync(path)).toBe(false)
    })
  ))

it.live("realPath reflects the new name after a move", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      const old = seed("old")
      const next = at("new")
      yield* fs.rename(old, next)
      expect(yield* fs.realPath(next)).toBe(native.realpathSync(next))
      expect((yield* Effect.flip(fs.realPath(old))).reason._tag).toBe("NotFound")
    })
  ))

it.live("the same existence probe tracks create, rename and recreate", () =>
  tree(({ fs, file, at, seed }) =>
    Effect.gen(function*() {
      const probe = fs.exists(file)
      expect(yield* probe).toBe(false)
      seed("data")
      expect(yield* probe).toBe(true)
      native.renameSync(file, at("old"))
      expect(yield* probe).toBe(false)
      seed("data", "new")
      expect(yield* probe).toBe(true)
    })
  ))
