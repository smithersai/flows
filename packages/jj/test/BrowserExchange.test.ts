import { Effect } from "effect"
import * as fs from "node:fs"
import { expect, it } from "vitest"
import * as Browser from "../src/browser/BrowserJj.ts"
import { isJjError } from "../src/Jj.ts"
import { fakeFlowsJjWasm } from "./FakeFlowsJjWasm.ts"

const run = Effect.runPromise
const ok = { ok: { changeId: "abc", status: "clean", diff: "patch" } }
const fixture = (response: unknown = ok, root = "/repo") => {
  const log: string[] = []
  const wasm = fakeFlowsJjWasm({ response: JSON.stringify(response), logAllocs: true })
  const jj = Browser.make({ fs, wasm, root, onStderr: (text) => log.push(text) })
  const requests = () => log.filter((x) => x.startsWith("{")).map((x) => JSON.parse(x) as Record<string, unknown>)
  return { jj, log, requests }
}
it("empty and omitted snapshot messages remain distinguishable", async () => {
  const { jj, requests } = fixture()
  await run(jj.snapshot(""))
  await run(jj.snapshot())
  expect(requests()).toEqual([{ op: "snapshot", root: "/repo", message: "" }, { op: "snapshot", root: "/repo" }])
})

it("multiline descriptions and non-ASCII workspace roots round-trip through the request", async () => {
  const { jj, requests } = fixture(ok, "/données/資料")
  const message = "café\n\"révision\" 📝"
  await run(jj.snapshot(message))
  expect(requests()).toEqual([{ op: "snapshot", root: "/données/資料", message }])
})

it("a short request after a long message contains no stale bytes", async () => {
  const { jj, requests } = fixture()
  await run(jj.snapshot("long".repeat(256)))
  await run(jj.status())
  expect(requests()[1]).toEqual({ op: "status", root: "/repo" })
})

it("restoring a pinned lane does not change the active root for later operations", async () => {
  const { jj, requests } = fixture()
  await run(jj.workspaceAdd("side", "/lane", "old"))
  await run(jj.restore("current"))
  expect(requests().slice(1)).toEqual([{ op: "restore", root: "/lane", changeId: "old" }, {
    op: "restore",
    root: "/repo",
    changeId: "current"
  }])
})

it("a refused workspace creation cannot trigger its follow-up restore", async () => {
  const { jj, requests } = fixture({ err: { code: "conflict", message: "occupied" } })
  expect(await run(Effect.flip(jj.workspaceAdd("lane", "/lane", "revision")))).toMatchObject({
    message: "jj workspaceAdd: occupied",
    code: "conflict"
  })
  expect(requests()).toHaveLength(1)
})

it("overlapping pinned lane requests restore each revision to its own path", async () => {
  const { jj, requests } = fixture()
  await run(Effect.all([jj.workspaceAdd("a", "/a", "one"), jj.workspaceAdd("b", "/b", "two")], { concurrency: 2 }))
  const calls = requests()
  expect(calls).toHaveLength(4)
  for (const [name, changeId] of [["a", "one"], ["b", "two"]] as const) {
    const added = calls.findIndex((x) => x.op === "workspaceAdd" && x.name === name)
    expect(added).toBeGreaterThanOrEqual(0)
    expect(calls.findIndex((x) => x.op === "restore" && x.root === "/" + name && x.changeId === changeId))
      .toBeGreaterThan(added)
  }
})

it("a pinned request using the default root keeps the parent at the mount root", async () => {
  const calls: string[] = []
  const jj = Browser.make({ fs, wasm: fakeFlowsJjWasm(), onStderr: (x) => calls.push(x) })
  await run(jj.workspaceAdd("lane", "/out", "x"))
  await run(jj.workspaceForget("lane"))
  expect(JSON.parse(calls.at(-1)!)).toEqual({ op: "workspaceForget", root: "/", name: "lane" })
})

it("diff output retains leading context spaces and final newlines", async () => {
  const diff = " text\n+é\n-©\n\n"
  expect(await run(fixture({ ok: { diff } }).jj.diff("x", "y"))).toBe(diff)
})

it("clean empty diff text is a successful result", async () => {
  expect(await run(fixture({ ok: { diff: "" } }).jj.diff("@", "@"))).toBe("")
})

it("a success payload can contain additional fields without widening the snapshot result", async () => {
  expect(await run(fixture({ ok: { changeId: "x", description: "subject", updated: true } }).jj.snapshot()))
    .toStrictEqual({ changeId: "x" })
})

it("void operations ignore returned diagnostics on success", async () => {
  const { jj } = fixture({ ok: { updatedFiles: 2 } })
  expect(await run(jj.restore("abc"))).toBeUndefined()
})

it("mixed results on the same instance do not poison a later method", async () => {
  const { jj, log } = fixture({ ok: { status: "clean" } })
  expect(await run(Effect.flip(jj.snapshot()))).toMatchObject({ code: "unknown" })
  expect(await run(jj.status())).toBe("clean")
  expect(log.filter((x) => x === "INIT")).toHaveLength(1)
})

it("a non-string change id is refused instead of being coerced into a revision", async () => {
  const { jj } = fixture({ ok: { changeId: 101 } })
  expect(await run(Effect.flip(jj.snapshot()))).toMatchObject({ message: expect.stringContaining("\"changeId\"") })
})

it("an explicit error wins over a simultaneous success payload", async () => {
  const { jj } = fixture({ ...ok, err: { code: "conflict", message: "retry" } })
  expect(await run(Effect.flip(jj.status()))).toMatchObject({ code: "conflict", message: "jj status: retry" })
})

it("unknown diagnostics retain their supplied command label", async () => {
  const { jj } = fixture({ err: { code: "unsupported", message: "later", command: "jj later" } })
  expect(await run(Effect.flip(jj.workspaceForget("lane")))).toMatchObject({
    code: "unknown",
    command: "jj later",
    message: "jj workspaceForget: later"
  })
})

it("non-text command metadata is omitted from a typed failure", async () => {
  const { jj } = fixture({ err: { code: "invalid_ref", message: "missing", command: 42 } })
  const failure = await run(Effect.flip(jj.diff("x", "y")))
  if (!isJjError(failure)) throw new Error("expected jj failure")
  expect(failure.code).toBe("invalid_ref")
  expect(failure.command).toBeUndefined()
})

it("operation-specific error prefixes remain distinct across simultaneous failures", async () => {
  const { jj } = fixture({ err: { code: "unknown", message: "stale" } })
  const failures = await run(Effect.all([Effect.flip(jj.status()), Effect.flip(jj.snapshot())], { concurrency: 2 }))
  expect(failures).toMatchObject([{ message: "jj status: stale" }, { message: "jj snapshot: stale" }])
})

it("a typed error releases both buffers before the next operation", async () => {
  const { jj, log } = fixture({ err: { code: "conflict", message: "retry" } })
  await run(Effect.flip(jj.status()))
  await run(Effect.flip(jj.restore("old")))
  expect(log.filter((x) => !x.startsWith("{"))).toEqual(["INIT", "ALOC", "FREE", "FREE", "ALOC", "FREE", "FREE"])
})

it("a response decoding failure does not retain either allocation", async () => {
  const { jj, log } = fixture(null)
  expect(await run(Effect.flip(jj.status()))).toMatchObject({
    message: expect.stringContaining("malformed ABI response")
  })
  expect(log.slice(-2)).toEqual(["FREE", "FREE"])
})

it("a trapped instance releases the semaphore and accepts a second operation", async () => {
  const log: string[] = []
  const jj = Browser.make({ fs, wasm: fakeFlowsJjWasm({ trap: true }), onStderr: (x) => log.push(x) })
  expect(await run(Effect.flip(jj.restore("old")))).toMatchObject({ command: "jj restore" })
  expect(await run(Effect.flip(jj.status()))).toMatchObject({ command: "jj status" })
  expect(log.filter((x) => x === "INIT")).toHaveLength(1)
})

it("two clients sharing a compiled module initialize separate reactors and roots", async () => {
  const wasm = await WebAssembly.compile(fakeFlowsJjWasm())
  const log: string[] = []
  const make = (root: string) => Browser.make({ fs, wasm, root, onStderr: (x) => log.push(x) })
  await run(make("/a").restore("one"))
  await run(make("/b").restore("two"))
  expect(log.filter((x) => x === "INIT")).toHaveLength(2)
  expect(log.filter((x) => x.startsWith("{")).map((x) => JSON.parse(x).root)).toEqual(["/a", "/b"])
})

it("repeating a prepared effect performs a fresh exchange on the same reactor", async () => {
  const { jj, requests, log } = fixture()
  const status = jj.status()
  expect(requests()).toEqual([])
  expect(await run(Effect.all([status, status]))).toEqual(["clean", "clean"])
  expect(requests()).toHaveLength(2)
  expect(log.filter((x) => x === "INIT")).toHaveLength(1)
})
