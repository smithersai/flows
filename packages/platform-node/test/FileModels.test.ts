import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { FastCheck as fc } from "effect/testing"
import * as native from "node:fs"
import { join } from "node:path"
import { tree } from "./NodeTree.ts"

const seed = Number(process.env.FC_SEED ?? 94183)
if (!Number.isSafeInteger(seed)) throw new Error("FC_SEED must be an integer")
it.live("all three-step write modes agree with a text replacement model", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      for (let trace = 0; trace < 27; trace++) {
        let model = "seed"
        native.writeFileSync(file, model)
        for (let step = 0; step < 3; step++) {
          const mode = Math.floor(trace / 3 ** step) % 3
          const flag = (["w", "a", "r+"] as const)[mode]!
          const word = ["x", "yz", "Q"][step]!
          yield* fs.writeFileString(file, word, { flag })
          model = flag === "w" ? word : flag === "a" ? model + word : word + model.slice(word.length)
          expect(native.readFileSync(file, "utf8")).toBe(model)
        }
      }
    })
  ))

it.live("the rename outcome matrix agrees with regular file replacement for present and absent endpoints", () =>
  tree(({ fs, at }) =>
    Effect.gen(function*() {
      for (let mask = 0; mask < 4; mask++) {
        const from = at("from-" + mask)
        const to = at("to-" + mask)
        if (mask & 1) native.writeFileSync(from, "source")
        if (mask & 2) native.writeFileSync(to, "destination")
        const result = yield* Effect.result(fs.rename(from, to))
        expect(result._tag).toBe(mask & 1 ? "Success" : "Failure")
        expect(native.existsSync(from)).toBe(false)
        expect(native.existsSync(to)).toBe(mask !== 0)
        if (mask) expect(native.readFileSync(to, "utf8")).toBe(mask & 1 ? "source" : "destination")
      }
    })
  ))

it.live("every subset of a three-branch tree matches recursive enumeration and glob projection", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      const names = ["a.txt", "b/b.txt", "c/d/c.log"]
      for (let mask = 0; mask < 8; mask++) {
        const sub = at("root-" + mask)
        native.mkdirSync(sub)
        const files = names.filter((_, i) => mask & (1 << i))
        const expected = new Set<string>()
        for (const name of files) {
          seed("root-" + mask + "/" + name, "v")
          const segments = name.split("/")
          for (let i = 1; i <= segments.length; i++) expected.add(segments.slice(0, i).join("/"))
        }
        expect(yield* fs.readDirectory(sub, { recursive: true })).toEqual([...expected].sort())
        expect(yield* fs.glob(join(sub, "**/*.txt"), { root: sub })).toEqual(
          files.filter((x) => x.endsWith(".txt")).map((x) => join(sub, x))
        )
      }
    })
  ))

it.live("recursive removal and force cover the empty, absent and populated directory states", () =>
  tree(({ fs, at }) =>
    Effect.gen(function*() {
      for (const kind of ["absent", "empty", "full"]) {
        for (const recursive of [true, false]) {
          for (const force of [true, false]) {
            const dir = at([kind, recursive, force].join("-"))
            if (kind !== "absent") native.mkdirSync(dir)
            if (kind === "full") native.writeFileSync(join(dir, "entry"), "v")
            const result = yield* Effect.result(fs.remove(dir, { recursive, force }))
            const success = kind === "absent" ? force : kind === "empty" || recursive
            expect(result._tag).toBe(success ? "Success" : "Failure")
            expect(native.existsSync(dir)).toBe(kind === "full" && !recursive)
          }
        }
      }
    })
  ))

it.live("seeded offset byte views agree with native file storage", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const samples = fc.sample(fc.uint8Array({ maxLength: 512 }), { seed, numRuns: 12 })
      for (const value of samples) {
        const backing = Uint8Array.of(1, 2, ...value, 3)
        yield* fs.writeFile(file, backing.subarray(2, 2 + value.length))
        expect(native.readFileSync(file)).toEqual(Buffer.from(value))
      }
    })
  ))

it.live("seeded Unicode records appended in order remain independently decodable", () =>
  tree(({ fs, file }) =>
    Effect.gen(function*() {
      const rows = fc.sample(fc.array(fc.constantFrom("A", " ", "é", "🌐", "界", "\t"), { maxLength: 8 }), {
        seed,
        numRuns: 12
      })
      for (const row of rows) yield* fs.writeFileString(file, JSON.stringify(row) + "\n", { flag: "a" })
      const lines = (yield* fs.readFileString(file)).split("\n")
      expect(lines.pop()).toBe("")
      expect(lines.map((line) => JSON.parse(line))).toEqual(rows)
    })
  ))

it.live("seeded file generations preserve exact directory membership and latest contents", () =>
  tree(({ fs, root, at }) =>
    Effect.gen(function*() {
      const names = fc.constantFrom("a", "b", "c", "d")
      const model = new Map<string, string>()
      for (
        const [name, put, value] of fc.sample(fc.tuple(names, fc.boolean(), fc.string({ maxLength: 12 })), {
          seed,
          numRuns: 20
        })
      ) {
        if (put) {
          yield* fs.writeFileString(at(name), value)
          model.set(name, value)
        } else {
          yield* fs.remove(at(name), { force: true })
          model.delete(name)
        }
        expect(native.readdirSync(root).sort()).toEqual([...model.keys()].sort())
        for (const [key, data] of model) expect(native.readFileSync(at(key), "utf8")).toBe(data)
      }
      expect(yield* fs.readDirectory(root)).toEqual([...model.keys()].sort())
    })
  ))

it.live("seeded extension queries match a relative path filter on a generated tree", () =>
  tree(({ fs, root, at, seed: writeFixture }) =>
    Effect.gen(function*() {
      const spec = fc.tuple(
        fc.constantFrom("lib", "src", "generated", "lib/nested"),
        fc.constantFrom("txt", "ts", "log")
      )
      const names = fc.sample(spec, { seed, numRuns: 40 }).map(([folder, ext], i) => folder + "/entry" + i + "." + ext)
      for (const name of names) writeFixture(name)
      for (const ext of ["txt", "ts", "log"]) {
        const expected = names.filter((name) => name.endsWith("." + ext) && !name.startsWith("generated/")).map(at)
          .sort()
        const selected = yield* fs.glob("**/*." + ext, { root, exclude: ["generated/**"] })
        expect(selected.sort()).toEqual(expected)
      }
    })
  ))
