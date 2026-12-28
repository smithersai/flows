import { expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { decode, encode, files, problem, stats } from "./AdapterFixtures.ts"

function writer() {
  const calls: unknown[] = []
  const fs = files({
    writeFile: async (path, data, options) => {
      calls.push([path, [...data], options])
    }
  })
  return { fs, calls }
}

it.effect("a read uses only the returned view within a larger buffer", () =>
  Effect.gen(function*() {
    const view = encode("skiptextstop").subarray(4, 8)
    const fs = files({ readFile: async () => view })
    expect(yield* fs.readFileString("/file")).toBe("text")
  }))
it.effect("a binary read preserves bytes that are not valid UTF-8", () =>
  Effect.gen(function*() {
    const bytes = Uint8Array.of(255, 128, 0, 192)
    const fs = files({ readFile: async () => bytes })
    expect(yield* fs.readFile("image")).toEqual(bytes)
  }))
it.effect("the default string reader strips a leading UTF-8 byte order mark only", () =>
  Effect.gen(function*() {
    const fs = files({ readFile: async () => encode("\ufeffa\ufeffb") })
    expect(yield* fs.readFileString("text")).toBe("a\ufeffb")
  }))
it.effect("a truncated UTF-8 code point ends in a replacement character", () =>
  Effect.gen(function*() {
    const fs = files({ readFile: async () => Uint8Array.of(65, 226, 130) })
    expect(yield* fs.readFileString("text")).toBe("A\ufffd")
  }))
it.effect("an explicit UTF-16LE label decodes multibyte text", () =>
  Effect.gen(function*() {
    const fs = files({ readFile: async () => Uint8Array.of(65, 0, 187, 3) })
    expect(yield* fs.readFileString("text", "utf-16le")).toBe("Aλ")
  }))
it.effect("an alternate encoding applies to one read only", () =>
  Effect.gen(function*() {
    const fs = files({ readFile: async () => Uint8Array.of(233) })
    expect(yield* fs.readFileString("text", "windows-1252")).toBe("é")
    expect(yield* fs.readFileString("text")).toBe("\ufffd")
  }))
it.effect("missing content reports a read failure before encoding validation", () =>
  Effect.gen(function*() {
    const fs = files({
      readFile: async () => {
        throw problem("ENOENT")
      }
    })
    const err = yield* Effect.flip(fs.readFileString("draft", "unknown-label"))
    expect(err.reason).toMatchObject({ _tag: "NotFound", method: "readFile", pathOrDescriptor: "draft" })
  }))
it.effect("a prepared file read fetches the latest contents on each execution", () =>
  Effect.gen(function*() {
    let current = "old"
    const fs = files({ readFile: async () => encode(current) })
    const read = fs.readFileString("/latest")
    expect(yield* read).toBe("old")
    current = "new"
    expect(yield* read).toBe("new")
  }))
it.effect("a synchronous backend throw is returned as a typed read error", () =>
  Effect.gen(function*() {
    const cause = problem("EIO")
    const fs = files({
      readFile: () => {
        throw cause
      }
    })
    const err = yield* Effect.flip(fs.readFile("broken"))
    expect(err.reason).toMatchObject({ _tag: "Unknown", cause, pathOrDescriptor: "broken" })
  }))
it.effect("empty text still invokes the backend so it can truncate a file", () =>
  Effect.gen(function*() {
    const { fs, calls } = writer()
    yield* fs.writeFileString("draft", "")
    expect(calls).toStrictEqual([["draft", [], {}]])
  }))
it.effect("writing text emits exact UTF-8 bytes without newline translation", () =>
  Effect.gen(function*() {
    const { fs, calls } = writer()
    yield* fs.writeFileString("draft", "λ\r\n\u0000")
    expect(calls).toEqual([["draft", [206, 187, 13, 10, 0], {}]])
  }))
it.effect("unpaired UTF-16 surrogates are encoded as replacement characters", () =>
  Effect.gen(function*() {
    const { fs, calls } = writer()
    yield* fs.writeFileString("draft", "\ud800")
    expect(calls).toEqual([["draft", [239, 191, 189], {}]])
  }))
it.effect("a binary write honors the start and length of a typed-array view", () =>
  Effect.gen(function*() {
    const { fs, calls } = writer()
    yield* fs.writeFile("raw", Uint8Array.of(9, 1, 2, 9).subarray(1, 3))
    expect(calls).toEqual([["raw", [1, 2], {}]])
  }))
it.effect("zero is an explicit creation mode on binary writes", () =>
  Effect.gen(function*() {
    const { fs, calls } = writer()
    yield* fs.writeFile("raw", Uint8Array.of(8), { mode: 0 })
    expect(calls).toStrictEqual([["raw", [8], { mode: 0 }]])
  }))
it.effect("the string helper forwards mode together with the exclusive-create flag", () =>
  Effect.gen(function*() {
    const { fs, calls } = writer()
    yield* fs.writeFileString("note", "A", { flag: "wx", mode: 0o640 })
    expect(calls).toStrictEqual([["note", [65], { mode: 0o640, flag: "wx" }]])
  }))
it.effect("write options do not carry over to a later call", () =>
  Effect.gen(function*() {
    const { fs, calls } = writer()
    yield* fs.writeFileString("log", "1", { flag: "a" })
    yield* fs.writeFileString("log", "2")
    expect(calls).toStrictEqual([["log", [49], { flag: "a" }], ["log", [50], {}]])
  }))
it.effect("writing a string preserves storage errors rather than reporting a conversion error", () =>
  Effect.gen(function*() {
    const cause = problem("EEXIST")
    const fs = files({
      writeFile: async () => {
        throw cause
      }
    })
    const err = yield* Effect.flip(fs.writeFileString("note", "A", { flag: "wx" }))
    expect(err.reason).toMatchObject({ method: "writeFile", _tag: "AlreadyExists", cause })
  }))
it.effect("constructing a write is inert and rerunning it writes again", () =>
  Effect.gen(function*() {
    const { fs, calls } = writer()
    const write = fs.writeFileString("log", "event", { flag: "a" })
    expect(calls).toEqual([])
    yield* write
    yield* write
    expect(calls).toHaveLength(2)
  }))
it.effect("a failed write can be retried using the same encoded contents", () =>
  Effect.gen(function*() {
    const seen: string[] = []
    const fs = files({
      writeFile: async (_, data) => {
        seen.push(decode(data))
        if (seen.length === 1) throw problem("EIO")
      }
    })
    const write = fs.writeFileString("note", "draft")
    yield* Effect.flip(write)
    yield* write
    expect(seen).toEqual(["draft", "draft"])
  }))
it.effect("directory creation discards the backend's first-created-parent return value", () =>
  Effect.gen(function*() {
    const fs = files({ mkdir: async () => "/one" })
    expect(yield* fs.makeDirectory("/one/two", { recursive: true })).toBeUndefined()
  }))
it.effect("mkdir sends non-recursive creation without a fabricated mode by default", () =>
  Effect.gen(function*() {
    const calls: unknown[] = []
    const fs = files({ mkdir: async (_, options) => calls.push(options) })
    yield* fs.makeDirectory("draft")
    expect(calls).toStrictEqual([{ recursive: false }])
  }))
it.effect("a directory mode of zero is preserved", () =>
  Effect.gen(function*() {
    const calls: unknown[] = []
    const fs = files({ mkdir: async (_, options) => calls.push(options) })
    yield* fs.makeDirectory("draft", { mode: 0 })
    expect(calls).toStrictEqual([{ recursive: false, mode: 0 }])
  }))
it.effect("directory listings preserve backend order and spelling", () =>
  Effect.gen(function*() {
    const names = ["z", "a b", "λ", "A"]
    const fs = files({ readdir: async () => names })
    expect(yield* fs.readDirectory("draft")).toEqual(names)
  }))
it.effect("a recursive listing request does not change the next default listing", () =>
  Effect.gen(function*() {
    const calls: unknown[] = []
    const fs = files({
      readdir: async (path, options) => {
        calls.push([path, options])
        return []
      }
    })
    yield* fs.readDirectory("one", { recursive: true })
    yield* fs.readDirectory("two")
    expect(calls).toEqual([["one", { recursive: true }], ["two", { recursive: false }]])
  }))
it.effect("remove defaults to neither recursive nor forced", () =>
  Effect.gen(function*() {
    const calls: unknown[] = []
    const fs = files({
      rm: async (path, options) => {
        calls.push([path, options])
      }
    })
    yield* fs.remove("/one")
    expect(calls).toEqual([["/one", { recursive: false, force: false }]])
  }))
it.effect("forced and recursive removal are independently forwarded", () =>
  Effect.gen(function*() {
    const calls: unknown[] = []
    const fs = files({
      rm: async (_, options) => {
        calls.push(options)
      }
    })
    yield* fs.remove("one", { force: true })
    yield* fs.remove("two", { recursive: true })
    expect(calls).toEqual([{ recursive: false, force: true }, { recursive: true, force: false }])
  }))
it.effect("force does not swallow a backend I/O rejection", () =>
  Effect.gen(function*() {
    const fs = files({
      rm: async () => {
        throw problem("EIO")
      }
    })
    const err = yield* Effect.flip(fs.remove("draft", { force: true }))
    expect(err.reason).toMatchObject({ method: "remove", _tag: "Unknown" })
  }))
it.effect("realPath uses the supplied canonicalizer without a separate stat", () =>
  Effect.gen(function*() {
    const fs = files({ realpath: async (path) => "/mounted/" + path })
    expect(yield* fs.realPath("draft")).toBe("/mounted/draft")
  }))
it.effect("an explicit realPath rejection is not hidden by a successful stat", () =>
  Effect.gen(function*() {
    const fs = files({
      realpath: async () => {
        throw problem("ENOENT")
      },
      stat: async () => stats()
    })
    expect((yield* Effect.flip(fs.realPath("gone"))).reason).toMatchObject({ _tag: "NotFound", method: "realPath" })
  }))
it.effect("a stat-only realPath returns the caller's relative spelling unchanged", () =>
  Effect.gen(function*() {
    const fs = files({ stat: async () => stats() })
    expect(yield* fs.realPath("./folder//entry")).toBe("./folder//entry")
  }))
it.effect("an available access backend takes precedence over stat even for an existence check", () =>
  Effect.gen(function*() {
    const fs = files({
      access: async () => {
        throw problem("EIO")
      },
      stat: async () => stats()
    })
    expect((yield* Effect.flip(fs.access("/draft"))).reason).toMatchObject({ _tag: "Unknown", method: "access" })
    expect(yield* fs.exists("/draft")).toBe(true)
  }))
it.effect("explicit false access flags are supported by a stat-only backend", () =>
  Effect.gen(function*() {
    const seen: string[] = []
    const fs = files({
      stat: async (path) => {
        seen.push(path)
        return stats()
      }
    })
    yield* fs.access("draft", { readable: false, writable: false })
    expect(seen).toEqual(["draft"])
  }))
it.effect("a rejected mode check on a stat-only backend never requests metadata", () =>
  Effect.gen(function*() {
    let calls = 0
    const fs = files({
      stat: async () => {
        calls++
        return stats()
      }
    })
    expect((yield* Effect.flip(fs.access("draft", { readable: true }))).reason._tag).toBe("BadArgument")
    expect(calls).toBe(0)
  }))
it.effect("exists checks the latest backend state after a file appears", () =>
  Effect.gen(function*() {
    let present = false
    const fs = files({
      stat: async () => {
        if (!present) throw problem("ENOENT")
        return stats()
      }
    })
    const exists = fs.exists("draft")
    expect(yield* exists).toBe(false)
    present = true
    expect(yield* exists).toBe(true)
  }))
it.effect("plain object rejection codes are recognized without an Error instance", () =>
  Effect.gen(function*() {
    const fs = files({
      stat: async () => {
        throw { code: "ENOENT" }
      }
    })
    expect(yield* fs.exists("draft")).toBe(false)
  }))
it.effect("a message mentioning a missing file is not itself a missing-file code", () =>
  Effect.gen(function*() {
    const fs = files({
      stat: async () => {
        throw new Error("ENOENT")
      }
    })
    expect((yield* Effect.flip(fs.exists("draft"))).reason._tag).toBe("Unknown")
  }))
it.effect("unavailable stat fields remain absent instead of suggesting invented metadata", () =>
  Effect.gen(function*() {
    const fs = files({ stat: async () => stats() })
    const info = yield* fs.stat("file")
    for (
      const value of [
        info.atime,
        info.birthtime,
        info.ino,
        info.uid,
        info.gid,
        info.blocks,
        info.blksize,
        info.rdev,
        info.nlink
      ]
    ) {
      expect(value._tag).toBe("None")
    }
  }))
it.effect("size is preserved above the 32-bit boundary without allocating file contents", () =>
  Effect.gen(function*() {
    const fs = files({ stat: async () => stats({ size: 2 ** 32 + 7 }) })
    expect(BigInt((yield* fs.stat("big")).size)).toBe(4294967303n)
  }))
it.effect("a caller editing a returned mtime cannot modify another stat result", () =>
  Effect.gen(function*() {
    const fs = files({ stat: async () => stats({ mtimeMs: 1700 }) })
    Option.getOrThrow((yield* fs.stat("a")).mtime).setTime(10)
    expect(Option.getOrThrow((yield* fs.stat("a")).mtime).getTime()).toBe(1700)
  }))
it.effect("file classification short-circuits unused backend type probes", () =>
  Effect.gen(function*() {
    const unused = (): never => {
      throw new Error("unexpected type probe")
    }
    const fs = files({ stat: async () => stats({ isDirectory: unused, isSymbolicLink: unused }) })
    expect((yield* fs.stat("a")).type).toBe("File")
  }))
