import { Effect } from "effect"
import * as native from "node:fs"
import { bench } from "vitest"
import { hostTree, tree } from "./NodeTree.ts"

const settings = { time: 120, warmupTime: 30, warmupIterations: 1, iterations: 2, throws: true }
const data = Buffer.alloc(65537, 197)
data[65536] = 31
const text = "row α -- 🌐\n".repeat(1024)

// A sample owns an isolated workspace from acquisition through release. The
// Python helper's startup and the filesystem layer are part of each sample.
bench("atomic multi-chunk binary publication and readback", () =>
  Effect.runPromise(
    tree(({ fs, file }) =>
      Effect.gen(function*() {
        yield* fs.writeFile(file, data)
        if (!Buffer.from(yield* fs.readFile(file)).equals(data)) throw new Error("incomplete binary publication")
      })
    )
  ), settings)

bench("atomic UTF-8 write, append and decode", () =>
  Effect.runPromise(
    tree(({ fs, file }) =>
      Effect.gen(function*() {
        yield* fs.writeFileString(file, text)
        yield* fs.writeFileString(file, "done", { flag: "a" })
        if ((yield* fs.readFileString(file)) !== text + "done") throw new Error("incomplete text publication")
      })
    )
  ), settings)

bench("atomic directory publication by rename and metadata read", () =>
  Effect.runPromise(
    tree(({ fs, seed, at }) =>
      Effect.gen(function*() {
        seed("staging/data", data)
        yield* fs.rename(at("staging"), at("current"))
        const info = yield* fs.stat(at("current/data"))
        if (info.size !== BigInt(data.length) || native.existsSync(at("staging"))) throw new Error("incomplete move")
      })
    )
  ), settings)

bench("build and select sixty-four nested files with a tree exclusion", () =>
  Effect.runPromise(
    tree(({ fs, root, seed }) =>
      Effect.gen(function*() {
        for (let i = 0; i < 64; i++) seed((i % 2 === 0 ? "included/" : "ignored/") + i + ".txt")
        const hits = yield* fs.glob("**/*.txt", { root, exclude: ["ignored/**"] })
        if (hits.length !== 32 || hits.some((name) => !name.includes("/included/"))) {
          throw new Error("incorrect file selection")
        }
      })
    )
  ), settings)

bench("NodeHost staged export with atomic promotion and native readback", () =>
  Effect.runPromise(
    hostTree(({ fs, raw, file, at }) =>
      Effect.gen(function*() {
        yield* raw.writeFile(at("stage"), data)
        yield* fs.rename(at("stage"), file)
        if (!Buffer.from(yield* raw.readFile(file)).equals(data)) throw new Error("byte mismatch")
      })
    )
  ), settings)

bench("atomic parallel reads of four distinct files", () =>
  Effect.runPromise(
    tree(({ fs, seed }) =>
      Effect.gen(function*() {
        const files = ["a", "b", "c", "d"].map((name) => seed(name, text + name))
        const records = yield* Effect.forEach(files, (name) => fs.readFileString(name), { concurrency: 4 })
        if (records.length !== 4 || records.some((record, i) => record !== text + "abcd"[i])) {
          throw new Error("mixed reads")
        }
      })
    )
  ), settings)
