import { expect, it } from "@effect/vitest"
import { Effect, Sink, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { backend, bytes, collect, decode, encode, problem } from "./AdapterFixtures.ts"
import { capture, interpreter, output, request } from "./AdapterInterpreter.ts"

const transform = (prefix: string) =>
  Sink.map(Sink.collect<Uint8Array>(), (chunks) => encode(prefix + decode(bytes(chunks))))

it.effect("the combined stream omits ignored stdout and retains stderr", () =>
  Effect.gen(function*() {
    expect((yield* capture({ stdout: "ignore" })).all.map(decode)).toEqual(["err"])
  }))
it.effect("inherited stderr contributes no bytes to the combined stream", () =>
  Effect.gen(function*() {
    expect((yield* capture({ stderr: "inherit" })).all.map(decode)).toEqual(["out"])
  }))
it.effect("suppressing both outputs still preserves a nonzero exit code", () =>
  Effect.gen(function*() {
    const result = yield* capture({ stdout: "inherit", stderr: "ignore" }, output("report", "warning", 5))
    expect(result).toMatchObject({ stdout: [], stderr: [], all: [], code: 5 })
  }))
it.effect("stderr alone produces one combined chunk with no empty prefix", () =>
  Effect.gen(function*() {
    const result = yield* capture({}, output("", "warning"))
    expect(result.all.map(decode)).toEqual(["warning"])
  }))
it.effect("both outputs retain their own boundaries without inserted line endings", () =>
  Effect.gen(function*() {
    const result = yield* capture({}, output("first\nsecond", "last"))
    expect(result.all.map(decode)).toEqual(["first\nsecond", "last"])
  }))
it.effect("an overlapped stderr disposition preserves UTF-8 bytes", () =>
  Effect.gen(function*() {
    const result = yield* capture({ stderr: { stream: "overlapped" } }, output("", "🌲"))
    expect(bytes(result.stderr)).toEqual(Uint8Array.of(240, 159, 140, 178))
  }))
it.effect("captured output preserves embedded NUL and carriage returns", () =>
  Effect.gen(function*() {
    const result = yield* capture({}, output("A\u0000\r\nB", ""))
    expect([...bytes(result.stdout)]).toEqual([65, 0, 13, 10, 66])
  }))
it.effect("whitespace-only output is a real chunk", () =>
  Effect.gen(function*() {
    expect((yield* capture({}, output("\t \n", ""))).all.map(decode)).toEqual(["\t \n"])
  }))
it.effect("one large interpreter response is delivered without text truncation", () =>
  Effect.gen(function*() {
    const text = "abcλ".repeat(20000)
    const result = yield* capture({}, output(text, ""))
    expect(result.stdout).toHaveLength(1)
    expect(decode(result.stdout[0]!)).toBe(text)
  }))
it.effect("a nested stdout sink transforms both its individual and combined streams", () =>
  Effect.gen(function*() {
    const result = yield* capture({ stdout: { stream: transform("stdout:") } })
    expect(result.stdout.map(decode)).toEqual(["stdout:out"])
    expect(result.all.map(decode)).toEqual(["stdout:out", "err"])
  }))
it.effect("different sinks on each channel receive only their own text", () =>
  Effect.gen(function*() {
    const result = yield* capture({ stdout: transform("A-"), stderr: transform("B-") })
    expect(result.all.map(decode)).toEqual(["A-out", "B-err"])
    expect(result.stderr.map(decode)).toEqual(["B-err"])
  }))
it.effect("a completed handle can replay its output without a second interpreter call", () =>
  Effect.scoped(Effect.gen(function*() {
    let calls = 0
    const s = yield* interpreter(async () => output(String(++calls), ""))
    const handle = yield* s.spawn(request())
    expect(decode(yield* collect(handle.stdout))).toBe("1")
    expect(decode(yield* collect(handle.stdout))).toBe("1")
    expect(calls).toBe(1)
  })))
it.effect("reading combined output first does not drain either channel", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* interpreter()
    const h = yield* s.spawn(request())
    expect(decode(yield* collect(h.all))).toBe("outerr")
    expect(decode(yield* collect(h.stderr))).toBe("err")
    expect(decode(yield* collect(h.stdout))).toBe("out")
  })))
it.effect("a later call cannot overwrite an earlier handle's captured bytes", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* interpreter(async (line) => output(line))
    const first = yield* s.spawn(ChildProcess.make("one"))
    const second = yield* s.spawn(ChildProcess.make("two"))
    expect(decode(yield* collect(second.stdout))).toBe("two")
    expect(decode(yield* collect(first.stdout))).toBe("one")
  })))
it.effect("captured strings are independent of later edits to the result object", () =>
  Effect.scoped(Effect.gen(function*() {
    const result = output()
    const s = yield* interpreter(async () => result)
    const h = yield* s.spawn(request())
    result.stdout = "later"
    result.exitCode = 99
    expect(decode(yield* collect(h.stdout))).toBe("out")
    expect(yield* h.exitCode).toBe(0)
  })))
it.effect("the string helper can include stderr without inserting a separator", () =>
  Effect.gen(function*() {
    const s = yield* interpreter()
    expect(yield* s.string(request(), { includeStderr: true })).toBe("outerr")
  }))
it.effect("the line helper delivers a final unterminated line", () =>
  Effect.gen(function*() {
    const s = yield* interpreter(async () => output("first\nlast", ""))
    expect(yield* s.lines(request())).toEqual(["first", "last"])
  }))
it.effect("a nonzero interpreter result remains readable through the string helper", () =>
  Effect.gen(function*() {
    const s = yield* interpreter(async () => output("partial", "err", 1))
    expect(yield* s.string(request())).toBe("partial")
  }))
it.effect("an explicitly empty descriptor map is accepted", () =>
  Effect.gen(function*() {
    const s = yield* interpreter()
    expect(yield* s.string(request({ additionalFds: {} }))).toBe("out")
  }))
it.effect("explicit foreground and non-shell flags work together", () =>
  Effect.gen(function*() {
    const s = yield* interpreter(async (command) => output(command))
    expect(yield* s.string(request({ detached: false, shell: false }))).toBe("render")
  }))
it.effect("an empty environment is present even when every value is undefined", () =>
  Effect.gen(function*() {
    const options: unknown[] = []
    const s = yield* interpreter(async (_, opts) => {
      options.push(opts)
      return output()
    })
    yield* s.exitCode(request({ env: { LABEL: undefined } }))
    expect(options).toEqual([{ env: {} }])
  }))
it.effect("environment filtering preserves empty strings and non-ASCII values", () =>
  Effect.gen(function*() {
    const s = yield* interpreter(async (_, opts) => output(JSON.stringify(opts?.env)))
    const text = yield* s.string(request({ env: { LABEL: "", TITLE: "Río" } }))
    expect(JSON.parse(text)).toEqual({ LABEL: "", TITLE: "Río" })
  }))
it.effect("environment values do not leak into the next call on the same service", () =>
  Effect.gen(function*() {
    const options: unknown[] = []
    const s = yield* interpreter(async (_, opts) => {
      options.push(opts)
      return output()
    })
    yield* s.exitCode(request({ env: { COLOR: "blue" } }))
    yield* s.exitCode(request())
    expect(options).toEqual([{ env: { COLOR: "blue" } }, {}])
  }))
it.effect("the interpreter receives an independent copy of the supplied environment", () =>
  Effect.gen(function*() {
    const env = { LABEL: "hello" }
    const s = yield* interpreter(async (_, opts) => {
      expect(opts?.env).not.toBe(env)
      return output()
    })
    yield* s.exitCode(request({ env }))
    expect(env).toEqual({ LABEL: "hello" })
  }))
it.effect("cwd access checks the given path before passing the normalized path", () =>
  Effect.gen(function*() {
    const seen: unknown[] = []
    const fs = backend({
      access: async (path, mode) => {
        seen.push([path, mode])
      }
    })
    const s = yield* interpreter(async (_, opts) => {
      seen.push(opts)
      return output()
    }, fs)
    yield* s.exitCode(request({ cwd: "/workspace/./docs" }))
    expect(seen).toEqual([["/workspace/./docs", 0], { cwd: "/workspace/docs" }])
  }))
it.effect("a command without cwd never asks the filesystem to locate a directory", () =>
  Effect.gen(function*() {
    const fs = backend({
      access: async () => {
        throw problem("EIO")
      }
    })
    const s = yield* interpreter(async () => output("ready"), fs)
    expect(yield* s.string(request())).toBe("ready")
  }))
it.effect("a cwd lookup error keeps its filesystem method and original path", () =>
  Effect.gen(function*() {
    const fs = backend({
      access: async () => {
        throw problem("EIO")
      }
    })
    const s = yield* interpreter(async () => output(), fs)
    const err = yield* Effect.flip(s.exitCode(request({ cwd: "/working" })))
    expect(err.reason).toMatchObject({ method: "access", pathOrDescriptor: "/working", module: "FileSystem" })
  }))
it.effect("unsupported command options fail before a cwd lookup", () =>
  Effect.gen(function*() {
    let probes = 0
    const fs = backend({
      access: async () => {
        probes++
      }
    })
    const s = yield* interpreter(async () => output(), fs)
    const err = yield* Effect.flip(s.exitCode(request({ detached: true, cwd: "/work" })))
    expect(err.reason._tag).toBe("BadArgument")
    expect(probes).toBe(0)
  }))
it.effect("each execution rechecks the current working directory", () =>
  Effect.gen(function*() {
    let present = true
    const fs = backend({
      access: async () => {
        if (!present) throw problem("ENOENT")
      }
    })
    const s = yield* interpreter(async () => output(), fs)
    const read = s.string(request({ cwd: "/working" }))
    expect(yield* read).toBe("out")
    present = false
    expect((yield* Effect.flip(read)).reason._tag).toBe("NotFound")
  }))
it.effect("a failed interpreter call releases its permit for the next run", () =>
  Effect.gen(function*() {
    let calls = 0
    const s = yield* interpreter(async () => {
      if (++calls === 1) throw new Error("offline")
      return output("ready")
    })
    const run = s.string(request())
    yield* Effect.flip(run)
    expect(yield* run).toBe("ready")
  }))
it.effect("rejected requests do not consume process ids", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* interpreter()
    const first = yield* s.spawn(request())
    yield* Effect.flip(s.spawn(request({ detached: true })))
    const next = yield* s.spawn(request())
    expect(next.pid).toBe(first.pid + 1)
  })))
it.effect("interpreter failure before handle creation leaves the next id available", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* interpreter(async (line) => {
      if (line === "fail") throw new Error("failed")
      return output()
    })
    yield* Effect.flip(s.spawn(ChildProcess.make("fail")))
    expect((yield* s.spawn(request())).pid).toBe(1)
  })))
it.effect("two independent spawners keep separate process id sequences", () =>
  Effect.scoped(Effect.gen(function*() {
    const a = yield* interpreter(), b = yield* interpreter()
    yield* a.spawn(request())
    expect((yield* b.spawn(request())).pid).toBe(1)
    expect((yield* a.spawn(request())).pid).toBe(2)
  })))
it.effect("a failed kill leaves the already captured result available", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* interpreter(async () => output("done", "", 2))
    const h = yield* s.spawn(request())
    yield* Effect.flip(h.kill())
    expect(yield* h.isRunning).toBe(false)
    expect(yield* h.exitCode).toBe(2)
    expect(decode(yield* collect(h.all))).toBe("done")
  })))
