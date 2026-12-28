import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as BrowserJj from "../src/browser/BrowserJj.ts"
import { Jj } from "../src/Jj.ts"
import * as NodeJj from "../src/node/NodeJj.ts"
import { rootedSyncFs } from "./RootedSyncFs.ts"

const run = Effect.runPromise
let module: WebAssembly.Module | undefined
type Backend = "cli" | "wasm"
interface Checkout {
  readonly jj: Jj
  readonly repo: string
  readonly parent: string
  readonly save: (name: string, text: string) => void
  readonly read: (name: string) => string
  readonly snapshot: (message: string) => Promise<string>
}
const journey = async (backend: Backend, body: (checkout: Checkout) => Promise<void>) => {
  const parent = fs.mkdtempSync(join(tmpdir(), "flows-jj-journey-"))
  const repo = join(parent, "repo")
  const previous = process.cwd()
  try {
    fs.mkdirSync(repo)
    let jj: Jj
    if (backend === "cli") {
      execFileSync("jj", ["git", "init", repo], { cwd: parent, stdio: "ignore" })
      process.chdir(repo)
      jj = await run(Effect.provide(Jj, NodeJj.layer))
    } else {
      module ??= await WebAssembly.compile(
        Uint8Array.from(fs.readFileSync(new URL("../wasm/flows_jj.wasm", import.meta.url)))
      )
      jj = BrowserJj.make({ wasm: module, fs: rootedSyncFs(parent), root: "/repo" })
    }
    const save = (name: string, text: string) => fs.writeFileSync(join(repo, name), text)
    const read = (name: string) => fs.readFileSync(join(repo, name), "utf8")
    const snapshot = async (message: string) => (await run(jj.snapshot(message))).changeId
    await body({ jj, repo, parent, save, read, snapshot })
  } finally {
    if (backend === "cli") process.chdir(previous)
    fs.rmSync(parent, { recursive: true, force: true })
  }
}

for (const backend of ["cli", "wasm"] as const) {
  describe(backend + " working-copy history", () => {
    it("undoes and reapplies a commit that replaces a file with a differently named file", () =>
      journey(backend, async ({ jj, repo, save, snapshot, read }) => {
        save("before.txt", "before\n")
        const first = await snapshot("before")
        fs.unlinkSync(join(repo, "before.txt"))
        save("after.txt", "after\n")
        const second = await snapshot("after")
        await run(jj.restore(first))
        expect(read("before.txt")).toBe("before\n")
        expect(fs.existsSync(join(repo, "after.txt"))).toBe(false)
        await run(jj.restore(second))
        expect(read("after.txt")).toBe("after\n")
        expect(fs.existsSync(join(repo, "before.txt"))).toBe(false)
      }))

    it("reverses a historical diff without changing the current working files", () =>
      journey(backend, async ({ jj, save, snapshot, read }) => {
        save("line.txt", "old\n")
        const from = await snapshot("old")
        save("line.txt", "new\n")
        const to = await snapshot("new")
        save("line.txt", "working\n")
        const forward = await run(jj.diff(from, to))
        const reverse = await run(jj.diff(to, from))
        expect(forward).toContain("-old")
        expect(forward).toContain("+new")
        expect(reverse).toContain("+old")
        expect(reverse).toContain("-new")
        expect(read("line.txt")).toBe("working\n")
      }))

    it("recovers from a missing revision before committing a later change", () =>
      journey(backend, async ({ jj, save, read, snapshot }) => {
        save("file.txt", "base\n")
        const base = await snapshot("base")
        const failure = await run(Effect.flip(jj.restore("nosuchchangeid")))
        expect(failure.code).toBe("invalid_ref")
        expect(read("file.txt")).toBe("base\n")
        save("file.txt", "later\n")
        const later = await snapshot("later")
        expect(await run(jj.diff(base, later))).toContain("+later")
      }))

    it("preserves binary bytes and an empty companion file across a rollback", () =>
      journey(backend, async ({ jj, repo, save, snapshot }) => {
        const file = join(repo, "blob.bin")
        const bytes = Buffer.from([0, 1, 128, 255, 0])
        fs.writeFileSync(file, bytes)
        save("empty.txt", "")
        const first = await snapshot("binary")
        save("blob.bin", "replaced")
        save("empty.txt", "nonempty")
        await snapshot("replaced")
        await run(jj.restore(first))
        expect(fs.readFileSync(file)).toEqual(bytes)
        expect(fs.statSync(join(repo, "empty.txt")).size).toBe(0)
      }))
  })
}

it("a pinned CLI workspace remains independent when its source is advanced and the lane forgotten", () =>
  journey("cli", async ({ jj, parent, save, read, snapshot }) => {
    save("value.txt", "original\n")
    const id = await snapshot("base")
    const lane = join(parent, "lane")
    await run(jj.workspaceAdd("review", lane, id))
    save("value.txt", "updated\n")
    await snapshot("advance")
    await run(jj.workspaceForget("review"))
    expect(fs.readFileSync(join(lane, "value.txt"), "utf8")).toBe("original\n")
    expect(read("value.txt")).toBe("updated\n")
    await run(jj.restore(id))
    expect(read("value.txt")).toBe("original\n")
  }))
