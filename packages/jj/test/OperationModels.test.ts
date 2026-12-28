import { Effect, Schema } from "effect"
import { FastCheck as fc } from "effect/testing"
import * as fs from "node:fs"
import { expect, it } from "vitest"
import * as Browser from "../src/browser/BrowserJj.ts"
import { Errno } from "../src/browser/WasiPreview1.ts"
import { JjError, jjError } from "../src/Jj.ts"
import { fakeFlowsJjWasm } from "./FakeFlowsJjWasm.ts"
import { withFile } from "./FileSession.ts"

const seed = Number(process.env.FC_SEED ?? 49331)
if (!Number.isSafeInteger(seed)) throw new Error("FC_SEED must be an integer")
const options = { seed, numRuns: 48 }
const ascii = fc.array(fc.constantFrom("a", "b", "X", "0", " "), { maxLength: 6 }).map((chars) => chars.join(""))
const overwrite = (original: string, start: number, value: string) =>
  value.length === 0
    ? original
    : original.padEnd(start, "\0").slice(0, start) + value + original.slice(start + value.length)

it("all small positioned read windows leave the sequential cursor unchanged", () =>
  withFile((h) => {
    const fd = h.open()
    for (let position = 0; position <= 8; position++) {
      h.seek(fd, position)
      for (let offset = 0; offset <= 7; offset++) {
        for (let length = 0; length <= 7; length++) {
          expect(h.read(fd, [length], offset)).toBe("abcdef".slice(offset, offset + length))
          expect(h.tell(fd)).toBe(BigInt(position))
        }
      }
    }
  }))

it("all three-vector lengths through EOF consume only the bytes available", () =>
  withFile((h) => {
    const fd = h.open()
    for (let a = 0; a <= 4; a++) {
      for (let b = 0; b <= 4; b++) {
        for (let c = 0; c <= 4; c++) {
          h.seek(fd, 0)
          expect(h.read(fd, [a, b, c])).toBe("abcdef".slice(0, a + b + c))
          expect(h.tell(fd)).toBe(BigInt(Math.min(6, a + b + c)))
        }
      }
    }
  }))

it("every small seek from start, cursor or end either commits the target or retains position", () =>
  withFile((h) => {
    const fd = h.open()
    for (let at = 0; at <= 8; at++) {
      for (let whence = 0; whence < 3; whence++) {
        for (let n = -8; n <= 8; n++) {
          h.seek(fd, at)
          const expected = [0, at, 6][whence]! + n
          const result = h.call("fd_seek", fd, BigInt(n), whence, 0)
          expect(result).toBe(expected < 0 ? Errno.inval : Errno.success)
          expect(h.tell(fd)).toBe(BigInt(expected < 0 ? at : expected))
        }
      }
    }
  }))

it("each short directory buffer contains exactly the prefix of the complete encoding", () =>
  withFile((h) => {
    h.seed("é", "")
    h.ok("fd_readdir", 3, 4096, 512, 0n, 0)
    const full = h.data(4096, h.u32())
    for (let size = 0; size <= full.length + 1; size++) {
      new Uint8Array(h.memory.buffer, 4096, 512).fill(255)
      h.ok("fd_readdir", 3, 4096, size, 0n, 0)
      expect(h.u32()).toBe(Math.min(size, full.length))
      expect(h.data(4096, h.u32())).toEqual(full.slice(0, size))
      expect(h.data(4096 + size, 1)[0]).toBe(255)
    }
  }))

it("every four-step combination of seek, append toggle and write agrees with a cursor model", () =>
  withFile((h) => {
    for (let trace = 0; trace < 81; trace++) {
      h.seed("file", "abc")
      const fd = h.open()
      let text = "abc", cursor = 0, append = false
      for (let i = 0; i < 4; i++) {
        const op = Math.floor(trace / 3 ** i) % 3
        if (op === 0) {
          h.seek(fd, 1)
          cursor = 1
        }
        if (op === 1) {
          append = !append
          h.ok("fd_fdstat_set_flags", fd, append ? 1 : 0)
        }
        if (op === 2) {
          h.write(fd, ["X"])
          if (append) cursor = text.length
          text = overwrite(text, cursor, "X")
          cursor++
        }
        expect(h.tell(fd)).toBe(BigInt(cursor))
        expect(h.file()).toBe(text)
      }
      h.ok("fd_close", fd)
    }
  }))

it("seeded sequential and positioned writes follow a byte-array overwrite model", () =>
  withFile((h) => {
    const fd = h.open()
    let reference = "abcdef", cursor = 0
    for (
      const [offset, parts, positioned] of fc.sample(
        fc.tuple(fc.integer({ min: 0, max: 24 }), fc.array(ascii, { maxLength: 4 }), fc.boolean()),
        options
      )
    ) {
      if (!positioned) h.seek(fd, offset)
      const word = parts.join("")
      expect(h.write(fd, parts, positioned ? offset : undefined)).toBe(word.length)
      reference = overwrite(reference, offset, word)
      if (!positioned) cursor = offset + word.length
      expect(h.tell(fd)).toBe(BigInt(cursor))
      expect(h.file()).toBe(reference)
    }
  }))

it("seeded truncate and resize operations preserve the surviving prefix and existing position", () =>
  withFile((h) => {
    const fd = h.open()
    let reference = "abcdef"
    for (
      const [size, offset, word] of fc.sample(
        fc.tuple(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 15 }), ascii),
        options
      )
    ) {
      h.seek(fd, offset)
      h.ok("fd_filestat_set_size", fd, BigInt(size))
      reference = reference.slice(0, size).padEnd(size, "\0")
      expect(h.tell(fd)).toBe(BigInt(offset))
      h.write(fd, [word])
      reference = overwrite(reference, offset, word)
      expect(h.file()).toBe(reference)
    }
  }))

it("seeded independent descriptor schedules keep private sequential positions", () =>
  withFile((h) => {
    const rows = [h.open(), h.open(), h.open()].map((fd) => ({ fd, at: 0 }))
    for (
      const [index, offset, n] of fc.sample(
        fc.tuple(
          fc.integer({ min: 0, max: 2 }),
          fc.option(fc.integer({ min: 0, max: 6 })),
          fc.integer({ min: 0, max: 4 })
        ),
        options
      )
    ) {
      const row = rows[index]!
      if (offset !== null) {
        row.at = offset
        h.seek(row.fd, offset)
      }
      const chunk = "abcdef".slice(row.at, row.at + n)
      expect(h.read(row.fd, [n])).toBe(chunk)
      row.at += chunk.length
      for (const item of rows) expect(h.tell(item.fd)).toBe(BigInt(item.at))
    }
  }))

it("seeded snapshot labels survive the guest JSON transport", async () => {
  const calls: string[] = []
  const jj = Browser.make({
    fs,
    wasm: fakeFlowsJjWasm({ response: "{\"ok\":{\"changeId\":\"id\"}}" }),
    onStderr: (x) => calls.push(x)
  })
  const messages = fc.array(fc.constantFrom("é", "\n", "🌍", " ", "α", "a", "\""), { maxLength: 45 }).map((parts) =>
    parts.join("")
  )
  for (const message of fc.sample(messages, options)) {
    await Effect.runPromise(jj.snapshot(message))
    expect(JSON.parse(calls.at(-1)!)).toEqual({ root: "/", op: "snapshot", message })
  }
})

it("seeded concurrent workspace adds route each pin to its intended root", async () => {
  const requests: Array<Record<string, string>> = []
  const jj = Browser.make({
    fs,
    wasm: fakeFlowsJjWasm(),
    onStderr: (x) => {
      if (x.startsWith("{")) requests.push(JSON.parse(x))
    }
  })
  const choices = fc.sample(fc.boolean(), options)
  await Effect.runPromise(
    Effect.forEach(choices, (pin, i) => jj.workspaceAdd("lane" + i, "/lane" + i, pin ? "rev" + i : undefined), {
      concurrency: 5
    })
  )
  const restores = requests.filter((x) => x.op === "restore")
  expect(requests.length).toBe(choices.length + choices.filter(Boolean).length)
  for (const [i, pin] of choices.entries()) {
    const matching = restores.filter((x) => x.root === "/lane" + i)
    expect(matching.map((x) => x.changeId)).toEqual(pin ? ["rev" + i] : [])
  }
})

it("seeded error records retain their operation and diagnostic text through journal JSON", () => {
  const encode = Schema.encodeSync(JjError)
  const decode = Schema.decodeUnknownSync(JjError)
  const code = fc.constantFrom(
    "unknown" as const,
    "conflict" as const,
    "invalid_ref" as const,
    "not_installed" as const
  )
  for (
    const [reason, method, description] of fc.sample(
      fc.tuple(code, fc.constantFrom("restore", "snapshot", "status"), fc.string()),
      options
    )
  ) {
    const failure = jjError({ code: reason, method, description })
    expect(decode(JSON.parse(JSON.stringify(encode(failure))))).toMatchObject({
      code: reason,
      method,
      message: failure.message
    })
  }
})
