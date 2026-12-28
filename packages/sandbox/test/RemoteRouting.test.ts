import { expect, it } from "@effect/vitest"
import { Effect, Sink, Stream } from "effect"
import { ChildProcess as C } from "effect/unstable/process"
import * as R from "../src/RemoteChildProcessSpawner/index.ts"
import { bytes, custom, ok, run, text } from "./RemoteFixture.ts"

const output = (options: C.CommandOptions = {}, process: Partial<R.RemoteProcess> = {}) =>
  run(custom(process), (s) =>
    Effect.gen(function*() {
      const child = yield* s.spawn(C.make("job", [], options))
      return { out: yield* text(child.stdout), err: yield* text(child.stderr), status: yield* child.exitCode }
    }))
const line = (command: C.Command) =>
  Effect.gen(function*() {
    const calls: { name: string; options: R.RemoteOptions }[] = []
    yield* run(custom({}, (name, options) => calls.push({ name, options })), (s) => s.exitCode(command))
    expect(calls).toHaveLength(1)
    return calls[0]!
  })
const pipeline = (left: C.CommandOptions, right: C.CommandOptions) =>
  C.pipeTo(C.make("read", [], left), C.make("write", [], right))
const route = (command: C.Command) =>
  run(custom(), (s) =>
    Effect.gen(function*() {
      const handle = yield* s.spawn(command)
      return [yield* text(handle.stdout), yield* text(handle.stderr)]
    }))
const failure = new R.ProviderError({ code: "timeout", message: "read stalled" })
const broken = Stream.fail(failure)
const upper = Sink.map(
  Sink.collect<Uint8Array>(),
  (chunks) => new TextEncoder().encode(chunks.map((c) => new TextDecoder().decode(c)).join("").toUpperCase())
)

it.effect("ignoring stdout does not hide stderr or replace the process code", () =>
  Effect.gen(function*() {
    expect(yield* output({ stdout: "ignore" })).toEqual({ out: "", err: "def", status: 4 })
  }))
it.effect("inherited stderr is unavailable to a consumer while stdout remains piped", () =>
  Effect.gen(function*() {
    expect(yield* output({ stderr: "inherit" })).toEqual({ out: "abc", err: "", status: 4 })
  }))
it.effect("a configured stderr sink transforms only the error channel", () =>
  Effect.gen(function*() {
    expect(yield* output({ stderr: { stream: upper } })).toEqual({ out: "abc", err: "DEF", status: 4 })
  }))
it.effect("independent output sinks remain separate on a noisy command", () =>
  Effect.gen(function*() {
    expect(yield* output({ stdout: upper, stderr: upper })).toEqual({ out: "ABC", err: "DEF", status: 4 })
  }))
it.effect("overlapped streams accept output on both channels", () =>
  Effect.gen(function*() {
    expect(yield* output({ stdout: { stream: "overlapped" }, stderr: "overlapped" })).toEqual({
      out: "abc",
      err: "def",
      status: 4
    })
  }))
it.effect("an ignored failing output stream is never pulled", () =>
  Effect.gen(function*() {
    expect(yield* output({ stdout: "ignore" }, { stdout: broken })).toEqual({ out: "", err: "def", status: 4 })
  }))
it.effect("a hidden error stream cannot fail a buffered command", () =>
  Effect.gen(function*() {
    const cmd = C.make("job", [], { stderr: { stream: "ignore" } })
    const result = yield* run(custom({ stderr: broken }), (s) => s.string(cmd, { includeStderr: true }))
    expect(result).toBe("abc")
  }))
it.effect("a merged stream cannot reintroduce an inherited stdout channel", () =>
  Effect.gen(function*() {
    const result = yield* run(custom(), (s) =>
      Effect.flatMap(s.spawn(C.make("job", [], { stdout: "inherit" })), (h) => text(h.all)))
    expect(result).toBe("def")
  }))
it.effect("a merged stream is empty when both streams are hidden", () =>
  Effect.gen(function*() {
    const cmd = C.make("job", [], { stdout: "ignore", stderr: "inherit" })
    expect(yield* run(custom(), (s) => Effect.flatMap(s.spawn(cmd), (h) => text(h.all)))).toBe("")
  }))
it.effect("merged data respects output transformations", () =>
  Effect.gen(function*() {
    const cmd = C.make("job", [], { stdout: { stream: upper }, stderr: "ignore" })
    expect(yield* run(custom(), (s) => Effect.flatMap(s.spawn(cmd), (h) => text(h.all)))).toBe("ABC")
  }))
it.effect("merged output retains the failing channel's identity", () =>
  Effect.gen(function*() {
    const e = yield* run(custom({ stderr: broken }), (s) =>
      Effect.gen(function*() {
        const h = yield* s.spawn(ok)
        return yield* Effect.flip(Stream.runDrain(h.all))
      }))
    expect(e.reason).toMatchObject({ method: "stderr", _tag: "TimedOut" })
  }))
it.effect("a failed stdout read does not change the exit code", () =>
  Effect.gen(function*() {
    yield* run(custom({ stdout: broken }), (s) =>
      Effect.gen(function*() {
        const h = yield* s.spawn(ok)
        yield* Effect.flip(text(h.stdout))
        expect(yield* h.exitCode).toBe(4)
      }))
  }))
it.effect("a failed stderr read leaves the ordinary output readable", () =>
  Effect.gen(function*() {
    yield* run(custom({ stderr: broken }), (s) =>
      Effect.gen(function*() {
        const h = yield* s.spawn(ok)
        yield* Effect.flip(text(h.stderr))
        expect(yield* text(h.stdout)).toBe("abc")
      }))
  }))
it.effect("a stream failure identifies the entire rendered pipeline", () =>
  Effect.gen(function*() {
    const err = yield* run(custom({ stdout: broken }), (s) => Effect.flip(s.string(pipeline({}, {}))))
    expect(err.message).toContain("read | write")
    expect(err.message).toContain("read stalled")
  }))
it.effect("buffered output reassembles a Unicode character split across byte chunks", () =>
  Effect.gen(function*() {
    const data = new TextEncoder().encode("🚀π")
    const stdout = Stream.fromArray([...data].map((byte) => new Uint8Array([byte])))
    expect(yield* run(custom({ stdout }), (s) => s.string(ok))).toBe("🚀π")
  }))
it.effect("empty chunks in a stream do not signal end of file", () =>
  Effect.gen(function*() {
    expect((yield* output({}, { stdout: bytes("a", "", "b", "", "c") })).out).toBe("abc")
  }))
it.effect("output streams preserve embedded zero bytes and line endings", () =>
  Effect.gen(function*() {
    const source = "\u0000a\r\n\tend\n"
    expect((yield* output({}, { stdout: bytes(source) })).out).toBe(source)
  }))
it.effect("a provider's chunk order survives the adapter before decoding", () =>
  Effect.gen(function*() {
    const chunks = yield* run(custom({ stdout: bytes("one", "two", "three") }), (s) =>
      Effect.flatMap(s.spawn(ok), (h) => Stream.runCollect(h.stdout)))
    expect(Array.from(chunks, (part) =>
      new TextDecoder().decode(part))).toEqual(["one", "two", "three"])
  }))
it.effect("the leading command owns a pipeline's working directory", () =>
  Effect.gen(function*() {
    expect((yield* line(pipeline({ cwd: "/first" }, { cwd: "/last" }))).options.cwd).toBe("/first")
  }))
it.effect("only the first stage supplies the provider environment", () =>
  Effect.gen(function*() {
    const rendered = yield* line(pipeline({ env: { MODE: "read" } }, { env: { MODE: "write", LAST: "1" } }))
    expect(rendered.options.env).toEqual({ MODE: "read" })
  }))
it.effect("absent leading options are not taken from the trailing command", () =>
  Effect.gen(function*() {
    const rendered = yield* line(pipeline({}, { env: { FOO: "bar" }, cwd: "/late" }))
    expect(rendered.options.cwd).toBeUndefined()
    expect(rendered.options.env).toBeUndefined()
  }))
it.effect("an explicitly unset environment entry reaches the provider", () =>
  Effect.gen(function*() {
    const rendered = yield* line(C.make("job", [], { env: { A: undefined, B: "" } }))
    expect(rendered.options.env).toStrictEqual({ A: undefined, B: "" })
  }))
it.effect("working directory and environment never become command arguments", () =>
  Effect.gen(function*() {
    expect((yield* line(C.make("job", ["one"], { cwd: "/scratch", env: { MODE: "fast" } }))).name).toBe("job one")
  }))
it.effect("a three-stage pipeline is submitted in one provider call", () =>
  Effect.gen(function*() {
    const cmd = C.pipeTo(pipeline({}, {}), C.make("report"))
    expect((yield* line(cmd)).name).toBe("read | write | report")
  }))
it.effect("right-associated pipelines still use the leftmost provider settings", () =>
  Effect.gen(function*() {
    const cmd = C.pipeTo(C.make("start", [], { cwd: "/root-dir" }), pipeline({ cwd: "/inner" }, {}))
    expect((yield* line(cmd)).options.cwd).toBe("/root-dir")
  }))
it.effect("a final stdout override takes precedence over an earlier pipe", () =>
  Effect.gen(function*() {
    expect(yield* route(pipeline({ stdout: "pipe" }, { stdout: "ignore" }))).toEqual(["", "def"])
  }))
it.effect("an intermediate stream filter cannot shadow the final output", () =>
  Effect.gen(function*() {
    const cmd = C.pipeTo(pipeline({}, { stdout: "ignore", stderr: "ignore" }), C.make("end"))
    expect(yield* route(cmd)).toEqual(["abc", "def"])
  }))
it.effect("deeply nested trailing stderr settings govern the returned handle", () =>
  Effect.gen(function*() {
    const cmd = C.pipeTo(C.make("start"), pipeline({}, { stderr: upper }))
    expect(yield* route(cmd)).toEqual(["abc", "DEF"])
  }))
it.effect("a pipeline accepts an explicit non-detached final stage", () =>
  Effect.gen(function*() {
    expect(yield* route(pipeline({ detached: false }, { detached: false }))).toEqual(["abc", "def"])
  }))
it.effect("a rendered empty argument keeps its position", () =>
  Effect.gen(function*() {
    expect((yield* line(C.make("render", ["before", "", "after"]))).name).toBe("render before '' after")
  }))
it.effect("a whitespace-bearing program name is a single token", () =>
  Effect.gen(function*() {
    expect((yield* line(C.make("build tool", ["format"]))).name).toBe("'build tool' format")
  }))
it.effect("an apostrophe in a filename survives literal argument rendering", () =>
  Effect.gen(function*() {
    expect((yield* line(C.make("render", ["Ada's notes"]))).name).toBe("render 'Ada'\\''s notes'")
  }))
it.effect("one pipeline stage can explicitly request raw line rendering", () =>
  Effect.gen(function*() {
    const cmd = C.pipeTo(C.make("read", ["a b"], { shell: true }), C.make("show", ["c d"]))
    expect((yield* line(cmd)).name).toBe("read a b | show 'c d'")
  }))
it.effect("in a nested pipeline a disallowed intermediate option aborts the whole submission", () =>
  Effect.gen(function*() {
    const p = R.TestRemote.make()
    const cmd = C.pipeTo(C.make("start"), pipeline({ stdin: { stream: bytes("input") } }, {}))
    const error = yield* run(p, (s) => Effect.flip(s.spawn(cmd)))
    expect(error.reason).toMatchObject({ _tag: "BadArgument" })
    expect(p.state.commands).toEqual([])
  }))
it.effect("invalid outer routing is reported before nested command options", () =>
  Effect.gen(function*() {
    const p = R.TestRemote.make()
    const cmd = C.pipeTo(pipeline({ detached: true }, {}), ok, { from: "stderr" })
    const error = yield* run(p, (s) => Effect.flip(s.spawn(cmd)))
    expect(error.message).toContain("pipe from stderr")
    expect(p.state.commands).toEqual([])
  }))
