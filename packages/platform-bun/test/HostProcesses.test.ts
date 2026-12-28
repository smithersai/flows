import { expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import * as Command from "effect/unstable/process/ChildProcess"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { host, workspace } from "./HostFixtures.ts"

// Use only this test runner's own executable and literal scripts, with no shell.
export const node = (program: string, options: Command.CommandOptions = {}, args: string[] = []) =>
  Command.make(process.execPath, ["-e", program, "--", ...args], options)
const echo = "process.stdout.write(JSON.stringify(process.argv.slice(1)))"
it.effect("an argv round trip keeps blank, spaced and Unicode arguments separate", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const args = ["", "two words", "λ", "--title"]
    expect(JSON.parse(yield* spawner.string(node(echo, {}, args)))).toEqual(args)
  })))
it.effect("the supplied cwd is resolved by the host filesystem before spawning", () =>
  host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    const cwd = file("work area")
    yield* fs.makeDirectory(cwd)
    const spawner = yield* ChildProcessSpawner
    expect(yield* spawner.string(node("process.stdout.write(process.cwd())", { cwd }))).toBe(yield* fs.realPath(cwd))
  })))
it.effect("a missing cwd fails before executing the fixture", () =>
  host(Effect.gen(function*() {
    const { file } = yield* workspace
    const spawner = yield* ChildProcessSpawner
    const error = yield* Effect.flip(spawner.exitCode(node("process.exitCode=3", { cwd: file("absent") })))
    expect(error.reason._tag).toBe("NotFound")
  })))
it.effect("a cwd can be created after a failed attempt and reused with the same command", () =>
  host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    const spawner = yield* ChildProcessSpawner
    const run = spawner.string(node("process.stdout.write('ready')", { cwd: file("draft") }))
    yield* Effect.flip(run)
    yield* fs.makeDirectory(file("draft"))
    expect(yield* run).toBe("ready")
  })))
it.effect("concurrent runs isolate the per-command environment", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const labels = ["draft", "final"]
    const actual = yield* Effect.forEach(labels, (label) =>
      spawner.string(node("process.stdout.write(process.env.FIXTURE_LABEL)", { env: { FIXTURE_LABEL: label } })), {
      concurrency: 2
    })
    expect(actual).toEqual(labels)
  })))
it.effect("line consumption handles CRLF, an interior blank and a final unterminated record", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    expect(yield* spawner.lines(node("process.stdout.write('one\\r\\n\\r\\ntwo')"))).toEqual(["one", "", "two"])
  })))
it.effect("reading stdout alone leaves diagnostics out of the document", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    expect(yield* spawner.string(node("process.stderr.write('diagnostic');process.stdout.write('report')"))).toBe(
      "report"
    )
  })))
it.effect("a diagnostic-only command can contribute to the combined output", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    expect(yield* spawner.string(node("process.stderr.write('warning')"), { includeStderr: true })).toBe("warning")
  })))
it.effect("ignoring stdout leaves the process exit status available", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    expect(yield* spawner.exitCode(node("process.stdout.write('discard');process.exitCode=7", { stdout: "ignore" })))
      .toBe(7)
  })))
it.effect("the completed handle exposes stable status and liveness", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const child = yield* spawner.spawn(node("process.exitCode=12"))
    expect(yield* child.exitCode).toBe(12)
    expect(yield* child.isRunning).toBe(false)
    expect(yield* child.exitCode).toBe(12)
  })))
it.effect("raw output preserves octets that are not UTF-8 text", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const child = yield* spawner.spawn(node("process.stdout.write(Buffer.from([0,255,128]))"))
    expect((yield* Stream.runCollect(child.stdout)).flatMap((chunk) => [...chunk])).toEqual([0, 255, 128])
    expect(yield* child.exitCode).toBe(0)
  })))
it.effect("two output pipes can be drained independently without losing either stream", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const child = yield* spawner.spawn(node("process.stdout.write('a');process.stderr.write('b')"))
    const [a, b] = yield* Effect.all([Stream.runCollect(child.stdout), Stream.runCollect(child.stderr)], {
      concurrency: 2
    })
    expect([a.flatMap((chunk) => [...chunk]), b.flatMap((chunk) => [...chunk])]).toEqual([[97], [98]])
  })))
it.effect("finite multi-chunk stdin reaches EOF and is returned as one text result", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const stdin = Stream.fromArray([Uint8Array.of(65), Uint8Array.of(66, 67)])
    expect(yield* spawner.string(node("process.stdin.pipe(process.stdout)", { stdin }))).toBe("ABC")
  })))
it.effect("a pipeline feeds the downstream stage without exposing intermediate output", () =>
  host(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const pipeline = Command.pipeTo(
      node("process.stdout.write('items')"),
      node("process.stdin.on('data',b=>process.stdout.write(b.toString().toUpperCase()))")
    )
    expect(yield* spawner.string(pipeline)).toBe("ITEMS")
  })))
it.effect("two executions of a prepared command observe different input document revisions", () =>
  host(Effect.gen(function*() {
    const { fs, root, file } = yield* workspace
    const spawner = yield* ChildProcessSpawner
    const run = spawner.string(node("process.stdout.write(require('node:fs').readFileSync('draft'))", { cwd: root }))
    yield* fs.writeFileString(file("draft"), "one")
    expect(yield* run).toBe("one")
    yield* fs.writeFileString(file("draft"), "two")
    expect(yield* run).toBe("two")
  })))
