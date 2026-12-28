import { Effect, Fiber } from "effect"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { beforeEach, expect, it, vi } from "vitest"
import { isJjError, Jj } from "../src/Jj.ts"
import * as NodeJj from "../src/node/NodeJj.ts"

const spawn = vi.hoisted(() => vi.fn())
vi.mock("node:child_process", () => ({ spawn }))
const run = <A, E>(use: (jj: Jj) => Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.provide(Effect.flatMap(Jj, use), NodeJj.layer))
const commands = () => spawn.mock.calls.map((call) => call[1] as string[])
beforeEach(() => {
  spawn.mockReset()
  spawn.mockImplementation(() => {
    throw new Error("unscripted command")
  })
})
interface Reply {
  stdout?: string
  stderr?: string
  code?: number
  earlyExit?: boolean
  error?: Error
}
const respond = (...replies: Reply[]) => {
  for (const reply of replies) {
    spawn.mockImplementationOnce(() => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const code = reply.code ?? 0
      const child = Object.assign(new EventEmitter(), { stdout, stderr, exitCode: code, signalCode: null })
      queueMicrotask(() => {
        if (reply.error) child.emit("error", reply.error)
        if (reply.earlyExit) child.emit("exit", code)
        for (const ch of reply.stdout ?? "") stdout.write(ch)
        for (const ch of reply.stderr ?? "") stderr.write(ch)
        stdout.end()
        stderr.end()
        child.emit("close", code)
      })
      return child
    })
  }
}
it("describe refusal stops before log or new", async () => {
  respond({ code: 1, stderr: "description failed" })
  expect(await run((j) => Effect.flip(j.snapshot("step")))).toMatchObject({
    message: "jj snapshot: description failed"
  })
  expect(commands()).toEqual([["describe", "--message=step", "--quiet"]])
})

it("a log refusal after describe leaves the working copy in place", async () => {
  respond({}, { code: 1, stderr: "No such revision: @" })
  expect(await run((j) => Effect.flip(j.snapshot("x")))).toMatchObject({ code: "invalid_ref" })
  expect(commands().map((args) => args[0])).toEqual(["describe", "log"])
})

it("a failed new never reports the id from a successful log", async () => {
  respond({ stdout: "abc\n" }, { code: 1, stderr: "Conflict: unresolved" })
  expect(await run((j) => Effect.flip(j.snapshot()))).toMatchObject({
    code: "conflict",
    message: "jj snapshot: Conflict: unresolved"
  })
  expect(commands().map((args) => args[0])).toEqual(["log", "new"])
})

it("only trimmed log output becomes the change id", async () => {
  respond({ stdout: "description" }, { stdout: "  abc\r\n", stderr: "notice" }, { stdout: "successor" })
  expect(await run((j) => j.snapshot("label"))).toEqual({ changeId: "abc" })
})

it("the same snapshot effect resolves a new id on every execution", async () => {
  respond({ stdout: "one" }, {}, { stdout: "two" }, {})
  const result = await run((j) => {
    const action = j.snapshot()
    return Effect.all([action, action])
  })
  expect(result).toEqual([{ changeId: "one" }, { changeId: "two" }])
  expect(commands().map((args) => args[0])).toEqual(["log", "new", "log", "new"])
})

it("retry after a failed advance takes a new snapshot reading", async () => {
  respond({ stdout: "old" }, { code: 2 }, { stdout: "fresh" }, {})
  const result = await run((j) => j.snapshot().pipe(Effect.retry({ times: 1 })))
  expect(result.changeId).toBe("fresh")
  expect(commands().map((args) => args[0])).toEqual(["log", "new", "log", "new"])
})

it("restore forwards a complete revset as a single argument and returns void", async () => {
  respond({ stdout: "restored" })
  expect(await run((j) => j.restore("latest(all(), 1)"))).toBeUndefined()
  expect(commands()).toEqual([["restore", "--from", "latest(all(), 1)"]])
})

it("diff preserves argument direction and git formatting", async () => {
  respond({ stdout: "  line\n\n" })
  expect(await run((j) => j.diff("old", "new"))).toBe("  line\n\n")
  expect(commands()).toEqual([["diff", "--from", "old", "--to", "new", "--git"]])
})

it("an empty diff target is refused before the CLI is consulted", async () => {
  expect(await run((j) => Effect.flip(j.diff("@", "")))).toMatchObject({
    code: "invalid_ref",
    message: "jj diff: empty revision string"
  })
  expect(spawn).not.toHaveBeenCalled()
})

it("diff delegates identical revisions so an unknown id can still fail", async () => {
  respond({ code: 1, stderr: "No such revision: absent" })
  expect(await run((j) => Effect.flip(j.diff("absent", "absent")))).toMatchObject({ code: "invalid_ref" })
  expect(commands()).toEqual([["diff", "--from", "absent", "--to", "absent", "--git"]])
})

it("an unpinned lane leaves revision selection to the workspace command", async () => {
  respond({ stdout: "added" })
  expect(await run((j) => j.workspaceAdd("lane", "root/side car"))).toBeUndefined()
  expect(commands()).toEqual([["workspace", "add", "--name", "lane", "root/side car"]])
})

it("a pinned lane is created in one CLI transaction without restoring the parent", async () => {
  respond({})
  await run((j) => j.workspaceAdd("topic", "work/β", "@-"))
  expect(commands()).toEqual([["workspace", "add", "--name", "topic", "--revision", "@-", "work/β"]])
})

it("workspace forget addresses the requested name and discards progress output", async () => {
  respond({ stdout: "removed" })
  expect(await run((j) => j.workspaceForget("lane-a"))).toBeUndefined()
  expect(commands()).toEqual([["workspace", "forget", "lane-a"]])
})

it("workspace creation errors identify the public method rather than a subcommand", async () => {
  respond({ code: 1, stderr: "destination occupied" })
  expect(await run((j) => Effect.flip(j.workspaceAdd("side", "lane")))).toMatchObject({
    message: "jj workspaceAdd: destination occupied",
    code: "unknown"
  })
})

it("constructing operations does not launch abandoned work", async () => {
  respond({ stdout: "clean" })
  await run((j) => {
    j.restore("@")
    j.snapshot("deferred")
    return j.status()
  })
  expect(commands()).toEqual([["status"]])
})

it("the CLI gets a closed input channel and distinct output pipes", async () => {
  respond({})
  await run((j) => j.status())
  expect(spawn).toHaveBeenCalledWith("jj", ["status"], { cwd: undefined, stdio: ["ignore", "pipe", "pipe"] })
})

it("status waits for close even when process exit precedes the final output", async () => {
  respond({ earlyExit: true, stdout: "working copy\n" })
  expect(await run((j) => j.status())).toBe("working copy\n")
})

it("concurrent commands collect their own streams without sharing output buffers", async () => {
  respond({ stdout: "first" }, { stdout: "second" })
  const result = await run((j) => Effect.all([j.status(), j.status()], { concurrency: 2 }))
  expect([...result].sort()).toEqual(["first", "second"])
  expect(commands()).toEqual([["status"], ["status"]])
})

it("a successful exit ignores diagnostic words in both streams", async () => {
  respond({ stdout: "conflicts: 0\n", stderr: "revision not found" })
  expect(await run((j) => j.status())).toBe("conflicts: 0\n")
})

it("classification can use stdout while the displayed explanation comes from stderr", async () => {
  respond({ code: 1, stdout: "no such revision", stderr: "cannot compare\n" })
  expect(await run((j) => Effect.flip(j.diff("x", "y")))).toMatchObject({
    code: "invalid_ref",
    message: "jj diff: cannot compare"
  })
})

it("a conflict diagnostic takes precedence over a secondary revision complaint", async () => {
  respond({ code: 1, stderr: "No such revision\nConflicting changes!" })
  expect(await run((j) => Effect.flip(j.restore("x")))).toMatchObject({ code: "conflict" })
})

it("leading diagnostic whitespace is stripped but internal line breaks are preserved", async () => {
  respond({ code: 2, stderr: "  first\n  second\n" })
  expect(await run((j) => Effect.flip(j.status()))).toMatchObject({ message: "jj status: first\n  second" })
})

it("whitespace-only stderr falls back to substantive stdout", async () => {
  respond({ code: 2, stderr: " \r\n", stdout: "  details\n" })
  expect(await run((j) => Effect.flip(j.workspaceForget("one")))).toMatchObject({
    message: "jj workspaceForget: details"
  })
})

it("a revision diagnostic split across multiple data events is classified after assembly", async () => {
  respond({ code: 1, stderr: "FAILED to Parse RevSet: incomplete" })
  expect(await run((j) => Effect.flip(j.diff("one", "two")))).toMatchObject({
    code: "invalid_ref",
    message: "jj diff: FAILED to Parse RevSet: incomplete"
  })
})

it("compound nouns mentioning conflict do not describe a merge conflict", async () => {
  respond({ code: 1, stderr: "Cannot find conflict-resolution metadata" })
  expect(await run((j) => Effect.flip(j.status()))).toMatchObject({ code: "unknown" })
})

it("a missing executable error retains its original cause even if close follows", async () => {
  const cause = Object.assign(new Error("not found"), { code: "ENOENT" })
  respond({ error: cause, code: 1, stderr: "revision not found" })
  const failure = await run((j) => Effect.flip(j.status()))
  expect(failure).toMatchObject({ code: "not_installed", message: "jj: command not found on PATH" })
  if (!isJjError(failure)) throw new Error("expected jj error")
  expect(failure.cause).toBe(cause)
})

it("a non-launch error includes the failing operation and retains the host object", async () => {
  const cause = Object.assign(new Error("resource unavailable"), { code: "EAGAIN" })
  respond({ error: cause, code: 1 })
  expect(await run((j) => Effect.flip(j.restore("x")))).toMatchObject({
    code: "unknown",
    message: "jj restore: resource unavailable",
    cause
  })
})

it("a failed command does not leave its diagnostics on a reused operation", async () => {
  respond({ code: 1, stderr: "conflicts" }, { code: 1, stderr: "backend busy" })
  const [first, next] = await run((j) => {
    const task = Effect.flip(j.status())
    return Effect.all([task, task])
  })
  expect(first.code).toBe("conflict")
  expect(next).toMatchObject({ code: "unknown", message: "jj status: backend busy" })
})

it("a command with no attached streams still settles on close", async () => {
  spawn.mockImplementationOnce(() => {
    const emitter = new EventEmitter()
    queueMicrotask(() => emitter.emit("close", 0))
    return emitter
  })
  expect(await run((j) => j.status())).toBe("")
})

it("interruption while reading the current id prevents advancement", async () => {
  const kill = vi.fn()
  spawn.mockImplementationOnce(() => Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill }))
  await run((j) =>
    Effect.gen(function*() {
      const child = yield* j.snapshot().pipe(Effect.forkChild({ startImmediately: true }))
      yield* Fiber.interrupt(child)
    })
  )
  expect(kill).toHaveBeenCalledWith("SIGKILL")
  expect(commands().map((args) => args[0])).toEqual(["log"])
})
