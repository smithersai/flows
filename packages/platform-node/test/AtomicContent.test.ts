import { expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import * as native from "node:fs"
import { tree } from "./NodeTree.ts"
it.live("a binary write publishes only the selected subarray", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const bytes = Uint8Array.of(99, 0, 127, 128, 255, 4)
      yield* fs.writeFile(file, bytes.subarray(1, 5))
      expect([...native.readFileSync(file)]).toEqual([0, 127, 128, 255])
    })
  ))

it.live("a binary read preserves every byte value without text conversion", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const data = Uint8Array.from({ length: 256 }, (_, i) => i)
      const path = seed("bytes", data)
      expect([...(yield* fs.readFile(path))]).toEqual([...data])
    })
  ))

it.live("a large binary read reassembles complete and trailing partial helper chunks", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const data = Buffer.alloc(2 * 65536 + 7)
      for (let i = 0; i < data.length; i++) data[i] = (i * 7) % 251
      expect(Buffer.from(yield* fs.readFile(seed("large", data))).equals(data)).toBe(true)
    })
  ))

it.live("text decoding waits for a complete UTF-8 character spanning a helper read boundary", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const value = "a".repeat(65535) + "🙂end"
      expect(yield* fs.readFileString(seed("long", value))).toBe(value)
    })
  ))

it.live("a large write drains all bytes across process stream boundaries", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const data = Buffer.alloc(160000, 201)
      data[159999] = 41
      yield* fs.writeFile(file, data)
      expect(native.readFileSync(file).equals(data)).toBe(true)
    })
  ))

it.live("a reused read returns separate mutable buffers and leaves persisted content alone", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("mutable", "alpha")
      const read = fs.readFile(path)
      const first = yield* read
      first.fill(0)
      expect(Buffer.from(yield* read).toString()).toBe("alpha")
      expect(native.readFileSync(path, "utf8")).toBe("alpha")
    })
  ))

it.live("a text write preserves embedded NUL and carriage returns byte for byte", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const text = "row\0one\r\nrow\ttwo\r"
      yield* fs.writeFileString(file, text)
      expect(native.readFileSync(file)).toEqual(Buffer.from(text))
    })
  ))

it.live("reading UTF-16LE data uses the requested decoder", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const value = "α🙂β"
      const path = seed("wide", Buffer.from(value, "utf16le"))
      expect(yield* fs.readFileString(path, "utf-16le")).toBe(value)
    })
  ))

it.live("the text and binary views differ only by UTF-8 BOM handling", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("bom", Uint8Array.of(239, 187, 191, 65))
      expect(yield* fs.readFileString(path)).toBe("A")
      expect([...(yield* fs.readFile(path))]).toEqual([239, 187, 191, 65])
    })
  ))

it.live("an incomplete UTF-8 tail decodes with a replacement character", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("tail", Uint8Array.of(97, 226, 130))
      expect(yield* fs.readFileString(path)).toBe("a�")
    })
  ))

it.live("zero-byte binary replacement truncates an existing nonempty file", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("truncate", "previous")
      yield* fs.writeFile(path, new Uint8Array())
      expect(native.statSync(path).size).toBe(0)
      expect(yield* fs.exists(path)).toBe(true)
    })
  ))

it.live("a zero-character append creates an absent file but preserves an existing one", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFileString(file, "", { flag: "a" })
      expect(native.statSync(file).size).toBe(0)
      native.writeFileSync(file, "old")
      yield* fs.writeFileString(file, "", { flag: "a" })
      expect(native.readFileSync(file, "utf8")).toBe("old")
    })
  ))

it.live("binary update mode overwrites a prefix without losing its unread suffix", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("prefix", Uint8Array.of(1, 2, 3, 4, 5))
      yield* fs.writeFile(path, Uint8Array.of(0, 255), { flag: "r+" })
      expect([...native.readFileSync(path)]).toEqual([0, 255, 3, 4, 5])
    })
  ))

it.live("an update longer than the source grows the file to the new payload length", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("grow", "old")
      yield* fs.writeFileString(path, "newer text", { flag: "r+" })
      expect(native.readFileSync(path, "utf8")).toBe("newer text")
    })
  ))

it.live("appending across binary and text operations preserves earlier bytes", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFile(file, Uint8Array.of(0, 255))
      yield* fs.writeFileString(file, "é", { flag: "a" })
      yield* fs.writeFile(file, Uint8Array.of(1), { flag: "a" })
      expect([...native.readFileSync(file)]).toEqual([0, 255, 195, 169, 1])
    })
  ))

it.live("a newly created file uses the requested creation mode subject to the process mask", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      yield* fs.writeFileString(file, "mode", { mode: 0o640 })
      expect(native.statSync(file).mode & 0o777).toBe(0o640 & ~process.umask())
    })
  ))

it.live("replacement does not reapply a creation mode to an existing file", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("mode", "before")
      native.chmodSync(path, 0o600)
      yield* fs.writeFile(path, Uint8Array.of(1), { mode: 0o644 })
      expect(native.statSync(path).mode & 0o777).toBe(0o600)
    })
  ))

it.live("file metadata reports UTF-8 byte size instead of code units", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("size", "α🙂")
      const info = yield* fs.stat(path)
      expect(info.type).toBe("File")
      expect(info.size).toBe(6n)
    })
  ))

it.live("stat reports a directory's type and device directly from the host", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      native.mkdirSync(file)
      const info = yield* fs.stat(file)
      expect(info.type).toBe("Directory")
      expect(info.dev).toBe(native.statSync(file).dev)
    })
  ))

it.live("access and modification timestamps remain distinct and use milliseconds", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("times")
      native.utimesSync(path, 1700000000, 1700000012)
      const info = yield* fs.stat(path)
      expect(Option.getOrThrow(info.atime).getTime()).toBe(1700000000000)
      expect(Option.getOrThrow(info.mtime).getTime()).toBe(1700000012000)
    })
  ))

it.live("regular-file metadata agrees with the host's inode and device identity", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("identity", "data")
      const info = yield* fs.stat(path)
      const raw = native.statSync(path)
      expect([info.dev, Option.getOrThrow(info.ino), Option.getOrThrow(info.nlink)]).toEqual([
        raw.dev,
        raw.ino,
        raw.nlink
      ])
    })
  ))

it.live("reported permissions exclude the regular file type bits", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("mode")
      native.chmodSync(path, 0o640)
      expect((yield* fs.stat(path)).mode).toBe(0o640)
    })
  ))

it.live("reusing a stat effect after replacement returns updated size", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("again", "one")
      const inspect = fs.stat(path)
      const first = yield* inspect
      native.writeFileSync(path, "second")
      expect((yield* inspect).size).toBe(6n)
      expect(first.size).toBe(3n)
    })
  ))

it.live("parallel text reads on the same file use their requested encodings independently", () =>
  tree(({ fs, seed }) =>
    Effect.gen(function*() {
      const path = seed("data", Uint8Array.of(0xe9, 0x41))
      const [utf, legacy] = yield* Effect.all([fs.readFileString(path), fs.readFileString(path, "windows-1252")], {
        concurrency: 2
      })
      expect([utf, legacy]).toEqual(["�A", "éA"])
    })
  ))

it.live("a larger binary publication can be read through ordinary UTF-8 string access", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const value = "draft 📝\n".repeat(8000)
      yield* fs.writeFile(file, new TextEncoder().encode(value))
      expect(yield* fs.readFileString(file)).toBe(value)
    })
  ))
