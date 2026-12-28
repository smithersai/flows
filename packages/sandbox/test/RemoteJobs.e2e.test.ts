import { expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import { ChildProcess as C } from "effect/unstable/process"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as R from "../src/RemoteChildProcessSpawner/index.ts"
import * as H from "../src/SandboxHealth/index.ts"
import { ok, run, text } from "./RemoteFixture.ts"

// The rendered command is only a lookup key. Each job executes a fixed,
// shell-free Node fixture, with an isolated environment and a bounded lifetime.
const tasks: ReadonlyMap<string, string> = new Map([
  ["ok", "process.stdout.write('ready')"],
  ["format 'my notes'", "process.stdout.write(JSON.stringify({title:'my notes'}))"],
  ["cwd", "process.stdout.write(require('node:fs').readFileSync('marker','utf8'))"],
  ["mode", "process.stdout.write(process.env.MODE ?? 'missing')"],
  ["warn", "process.stdout.write('partial');process.stderr.write('incomplete');process.exitCode=12"],
  ["records", "console.log('one');console.log('two');console.log('three')"],
  ["binary", "process.stdout.write(Buffer.from([0,1,255,127]))"],
  ["empty", "process.exitCode=0"]
])
const session = () => {
  let active = false
  const provider = R.Provider.of({
    session: "batch",
    open: () =>
      Effect.acquireRelease(
        Effect.sync(() => {
          active = true
        }),
        () =>
          Effect.sync(() => {
            active = false
          })
      ),
    spawn: (name, options) =>
      Effect.gen(function*() {
        const code = tasks.get(name)
        if (!active || code === undefined) {
          return yield* Effect.fail(new R.ProviderError({ code: "unavailable", message: "job unavailable" }))
        }
        const result = spawnSync(process.execPath, ["-e", code], {
          env: options.env ?? {},
          cwd: options.cwd,
          timeout: 5000,
          shell: false
        })
        if (result.error || result.status === null) {
          return yield* Effect.fail(
            new R.ProviderError({ code: "spawn_error", message: "job failed", cause: result.error })
          )
        }
        const stream = (data: Uint8Array) => data.length ? Stream.make(data) : Stream.empty
        return { stdout: stream(result.stdout), stderr: stream(result.stderr), exitCode: Effect.succeed(result.status) }
      })
  })
  const health = H.make({
    ping: Effect.suspend(() =>
      active ? Effect.void : Effect.fail(new R.ProviderError({ code: "unavailable", message: "closed" }))
    )
  })
  return { provider, health }
}

it.effect("a scoped job transitions through offline, live, and released health states", () =>
  Effect.gen(function*() {
    const { provider, health } = session()
    expect(yield* health.check).toMatchObject({ reason: "ping_failed" })
    yield* run(provider, (s) =>
      Effect.gen(function*() {
        expect(yield* health.check).toBeInstanceOf(H.Healthy)
        expect(yield* s.string(ok)).toBe("ready")
      }))
    expect(yield* health.check).toMatchObject({ reason: "ping_failed", message: "closed" })
  }))
it.effect("a rendered multi-word argument dispatches the correct formatting job", () =>
  Effect.gen(function*() {
    const result = yield* run(session().provider, (s) => s.string(C.make("format", ["my notes"])))
    expect(JSON.parse(result)).toEqual({ title: "my notes" })
  }))
it.effect("a workspace file is visible in a child started with an explicit directory", () =>
  Effect.gen(function*() {
    const cwd = mkdtempSync(join(tmpdir(), "remote job "))
    try {
      writeFileSync(join(cwd, "marker"), "workspace marker")
      expect(yield* run(session().provider, (s) => s.string(C.make("cwd", [], { cwd })))).toBe("workspace marker")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  }))
it.effect("per-command environment values do not leak to later jobs", () =>
  Effect.gen(function*() {
    yield* run(session().provider, (s) =>
      Effect.gen(function*() {
        expect(yield* s.string(C.make("mode", [], { env: { MODE: "review" } }))).toBe("review")
        expect(yield* s.string(C.make("mode"))).toBe("missing")
      }))
  }))
it.effect("a nonzero process retains stdout and stderr as separate channels", () =>
  Effect.gen(function*() {
    yield* run(session().provider, (s) =>
      Effect.gen(function*() {
        const child = yield* s.spawn(C.make("warn"))
        expect(yield* child.exitCode).toBe(12)
        expect(yield* text(child.stdout)).toBe("partial")
        expect(yield* text(child.stderr)).toBe("incomplete")
      }))
  }))
it.effect("a real process can be consumed as a sequence of lines", () =>
  Effect.gen(function*() {
    const lines = yield* run(session().provider, (s) => Stream.runCollect(s.streamLines(C.make("records"))))
    expect(Array.from(lines)).toEqual(["one", "two", "three"])
  }))
it.effect("the byte stream preserves binary output without text decoding", () =>
  Effect.gen(function*() {
    const data = yield* run(session().provider, (s) =>
      Effect.gen(function*() {
        const h = yield* s.spawn(C.make("binary"))
        return yield* Stream.runCollect(h.stdout)
      }))
    expect(Array.from(data).flatMap((chunk) => Array.from(chunk))).toEqual([0, 1, 255, 127])
  }))
it.effect("a refused task and a silent task cannot prevent a subsequent job", () =>
  Effect.gen(function*() {
    yield* run(session().provider, (s) =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(s.string(C.make("unknown")))
        expect(error.reason._tag).toBe("NotFound")
        expect(yield* s.string(C.make("empty"))).toBe("")
        expect(yield* s.string(ok)).toBe("ready")
      }))
  }))
