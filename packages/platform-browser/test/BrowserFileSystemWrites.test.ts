import { Effect, Stream } from "effect"
import * as node from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { make } from "../src/BrowserFileSystem/make.ts"

const fs = make(node)

// Each writable flag, plus the default, has one of four effects on the old bytes.
const modes = [
  [undefined, "replace"],
  ["w", "replace"],
  ["w+", "replace"],
  ["wx", "exclusive"],
  ["wx+", "exclusive"],
  ["a", "append"],
  ["a+", "append"],
  ["ax", "exclusive"],
  ["ax+", "exclusive"],
  ["r+", "overwrite"]
] as const

function model(mode: typeof modes[number][1], before: readonly number[] | undefined, input: readonly number[]) {
  switch (mode) {
    case "replace":
      return { bytes: input }
    case "exclusive":
      return before === undefined ? { bytes: input } : { bytes: before, error: "AlreadyExists" }
    case "append":
      return { bytes: [...(before ?? []), ...input] }
    case "overwrite":
      return before === undefined
        ? { bytes: undefined, error: "NotFound" }
        : { bytes: [...input, ...before.slice(input.length)] }
  }
}

const initial = [undefined, [], [0xff, 0, 0x80, 1]] as const
// Empty, shorter, equal and longer than the populated file, measured in bytes.
const payloads = [
  ["", []],
  ["λ", [0xce, 0xbb]],
  ["🌍", [0xf0, 0x9f, 0x8c, 0x8d]],
  ["🌍!", [0xf0, 0x9f, 0x8c, 0x8d, 0x21]]
] as const

it.each(modes)("finite model: flag %s implements %s for both write APIs", async (flag, mode) => {
  const root = await node.mkdtemp(join(tmpdir(), "flows-write-"))
  try {
    const options = flag === undefined ? undefined : { flag }
    for (const before of initial) {
      for (const [text, input] of payloads) {
        const expected = model(mode, before, input)
        for (const api of ["binary", "text"]) {
          const name = `${api}-${before?.length ?? "missing"}-${input.length}`
          const path = join(root, name)
          if (before !== undefined) await node.writeFile(path, Uint8Array.from(before))
          const write = api === "binary"
            ? fs.writeFile(path, Uint8Array.from(input), options)
            : fs.writeFileString(path, text, options)
          const outcome = await Effect.runPromise(Effect.match(write, {
            onSuccess: () => "written",
            onFailure: (error) => error.reason
          }))
          if (expected.error) {
            expect(outcome, name).toMatchObject({
              _tag: expected.error,
              module: "FileSystem",
              method: "writeFile",
              pathOrDescriptor: path,
              cause: { code: expected.error === "AlreadyExists" ? "EEXIST" : "ENOENT" }
            })
          } else {
            expect(outcome, name).toBe("written")
          }
          // Inspect the mount independently, including after rejected writes.
          if (expected.bytes === undefined) {
            await expect(node.stat(path), name).rejects.toMatchObject({ code: "ENOENT" })
          } else {
            expect([...await node.readFile(path)], name).toEqual(expected.bytes)
          }
        }
      }
    }
  } finally {
    await node.rm(root, { recursive: true, force: true })
  }
})

it("rechecks exclusivity on replay after a competing write and removal", async () => {
  const root = await node.mkdtemp(join(tmpdir(), "flows-exclusive-"))
  try {
    const path = join(root, "entry")
    const create = fs.writeFileString(path, "λ!", { flag: "ax+" })
    const read = Stream.runCollect(fs.stream(path, { offset: 1, chunkSize: 1, bytesToRead: 2 }))
    await Effect.runPromise(fs.writeFile(path, Uint8Array.of(0, 255, 128, 1), { flag: "wx" }))
    const conflict = await Effect.runPromise(Effect.flip(create))
    expect(conflict.reason).toMatchObject({ _tag: "AlreadyExists", cause: { code: "EEXIST" } })
    expect(await Effect.runPromise(read)).toEqual([Uint8Array.of(255), Uint8Array.of(128)])
    await Effect.runPromise(fs.remove(path))
    await Effect.runPromise(create)
    expect(await Effect.runPromise(read)).toEqual([Uint8Array.of(0xbb), Uint8Array.of(0x21)])
    expect([...await node.readFile(path)]).toEqual([0xce, 0xbb, 0x21])
  } finally {
    await node.rm(root, { recursive: true, force: true })
  }
})
