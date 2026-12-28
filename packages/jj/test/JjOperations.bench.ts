import { Effect } from "effect"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bench } from "vitest"
import * as Browser from "../src/browser/BrowserJj.ts"
import { withFile } from "./FileSession.ts"
import { rootedSyncFs } from "./RootedSyncFs.ts"

const settings = { time: 125, warmupTime: 35, warmupIterations: 2, iterations: 3, throws: true }
const compiled = await WebAssembly.compile(
  Uint8Array.from(fs.readFileSync(new URL("../wasm/flows_jj.wasm", import.meta.url)))
)

// Each timed iteration includes an isolated repo and a fresh reactor. Compilation
// is shared and no benchmark inherits another iteration's working-copy history.
const batch = async (operation: "status" | "diff" | "restore") => {
  const root = fs.mkdtempSync(join(tmpdir(), "flows-jj-bench-"))
  try {
    const repo = join(root, "repo")
    fs.mkdirSync(repo)
    const jj = Browser.make({ fs: rootedSyncFs(root), wasm: compiled, root: "/repo" })
    const file = join(repo, "story.txt")
    fs.writeFileSync(file, "original\n")
    const first = await Effect.runPromise(jj.snapshot("first"))
    if (!first.changeId) throw new Error("missing first change")
    if (operation === "status") {
      for (let i = 0; i < 4; i++) {
        const text = await Effect.runPromise(jj.status())
        if (text.length === 0) throw new Error("invalid status")
      }
      return
    }
    fs.writeFileSync(file, "revised\n")
    const second = await Effect.runPromise(jj.snapshot("second"))
    if (first.changeId === second.changeId) throw new Error("unchanged revision")
    if (operation === "diff") {
      const patch = await Effect.runPromise(jj.diff(first.changeId, second.changeId))
      if (!patch.includes("+revised") || !patch.includes("-original")) throw new Error("incomplete patch")
    } else {
      await Effect.runPromise(jj.restore(first.changeId))
      if (fs.readFileSync(file, "utf8") !== "original\n") throw new Error("incorrect restore")
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

bench("jj-lib fresh repo, initial snapshot and four status reads", () => batch("status"), settings)
bench("jj-lib fresh repo, two snapshots and historical diff", () => batch("diff"), settings)
bench("jj-lib fresh repo, two snapshots and working copy restore", () => batch("restore"), settings)

bench("WASI open and scatter read 64 KiB in sixteen blocks", () =>
  withFile((h) => {
    h.seed("file", "x".repeat(65536))
    const fd = h.open()
    for (let i = 0; i < 16; i++) {
      const block = h.read(fd, [1024, 1024, 1024, 1024])
      if (block.length !== 4096 || block[0] !== "x") throw new Error("short read")
    }
    if (h.tell(fd) !== 65536n) throw new Error("wrong position")
  }), settings)

bench("WASI open and gather write 64 KiB in sixteen blocks", () =>
  withFile((h) => {
    const fd = h.open()
    const words = Array<string>(4).fill("a".repeat(1024))
    for (let i = 0; i < 16; i++) if (h.write(fd, words) !== 4096) throw new Error("short write")
    if (h.file().length !== 65536) throw new Error("wrong file length")
  }), settings)

bench("WASI 64 positional replacements on one open file", () =>
  withFile((h) => {
    h.seed("file", "x".repeat(4096))
    const fd = h.open()
    for (let i = 0; i < 64; i++) h.write(fd, ["abcd"], i * 64)
    if (h.tell(fd) !== 0n || h.file() !== ("abcd" + "x".repeat(60)).repeat(64)) throw new Error("incorrect replacement")
  }), settings)
