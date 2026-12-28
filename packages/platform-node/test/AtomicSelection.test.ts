import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as native from "node:fs"
import { tree } from "./NodeTree.ts"
it.live("glob returns an empty array on an empty search directory", () =>
  tree(({ fs, root }) =>
    Effect.gen(function*() {
      expect(yield* fs.glob("**", { root })).toEqual([])
    })
  ))

it.live("a literal file pattern returns its absolute name without selecting a longer neighbor", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const exact = seed("readme.md")
      seed("readme.md.bak")
      expect(yield* fs.glob("readme.md", { root })).toEqual([exact])
    })
  ))

it.live("a nested search root limits enumeration even for the same basename", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      seed("sibling/doc.md")
      const expected = seed("selected/nested/doc.md")
      expect(yield* fs.glob(at("selected/**/*.md"), { root: at("selected") })).toEqual([expected])
    })
  ))

it.live("a trailing globstar selects descendants including directory entries but not the prefix", () =>
  tree(({ fs, root, seed, at }) =>
    Effect.gen(function*() {
      const leaf = seed("docs/sub/file")
      const direct = seed("docs/readme")
      seed("docs-other/ignored")
      expect(yield* fs.glob("docs/**", { root })).toEqual([direct, at("docs/sub"), leaf])
    })
  ))

it.live("two recursive spans may independently match zero or more components", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const paths = ["index/main.ts", "app/index/main.ts", "app/index/deep/main.ts", "index/sub/main.ts"].map((name) =>
        seed(name)
      )
      seed("indexing/main.ts")
      expect((yield* fs.glob("**/index/**/main.ts", { root })).sort()).toEqual(paths.sort())
    })
  ))

it.live("a repeated literal directory name does not duplicate matching descendants", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const key = seed("x/x/sub/item.log")
      expect(yield* fs.glob("**/x/**/*.log", { root })).toEqual([key])
    })
  ))

it.live("a star can represent an empty interior between literal fragments", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const left = seed("item.txt")
      const other = seed("item-v2.txt")
      seed("item/sub.txt")
      expect((yield* fs.glob("item*.txt", { root })).sort()).toEqual([left, other].sort())
    })
  ))

it.live("a question mark selects one Unicode character regardless of UTF-8 byte width", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const matches = ["a", "é", "界"].map((name) => seed(name + ".txt"))
      seed("ab.txt")
      expect((yield* fs.glob("?.txt", { root })).sort()).toEqual(matches.sort())
    })
  ))

it.live("dots, parentheses and plus signs in a pattern are literal filename characters", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const key = seed("build(v1)+.txt")
      seed("buildv11xtxt")
      expect(yield* fs.glob("build(v1)+.txt", { root })).toEqual([key])
    })
  ))

it.live("a directory-only segment class narrows the search before the filename test", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const first = seed("v1/index.ts")
      const second = seed("v2/index.ts")
      seed("v3/index.ts")
      seed("v1/deep/index.ts")
      expect(yield* fs.glob("v[12]/index.ts", { root })).toEqual([first, second])
    })
  ))

it.live("multiple exclusion patterns combine independently over nested paths", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const kept = seed("app/main.ts")
      seed("app/main.test.ts")
      seed("generated/output.ts")
      expect(yield* fs.glob("**/*.ts", { root, exclude: ["generated/**", "**/*.test.ts"] })).toEqual([kept])
    })
  ))

it.live("exclusions are relative to the selected search directory", () =>
  tree(({ fs, at, seed }) =>
    Effect.gen(function*() {
      const kept = seed("src/keep.ts")
      seed("src/skip.ts")
      seed("src/sub/skip.ts")
      const nested = at("src")
      expect(yield* fs.glob(at("src/**/*.ts"), { root: nested, exclude: ["**/skip.ts"] })).toEqual([kept])
    })
  ))

it.live("a literal directory match can be returned when it has no files", () =>
  tree(({ fs, root, at }) =>
    Effect.gen(function*() {
      native.mkdirSync(at("empty"))
      expect(yield* fs.glob("empty", { root })).toEqual([at("empty")])
    })
  ))

it.live("reusing a recursive query observes files moved between directories", () =>
  tree(({ fs, root, at, seed }) =>
    Effect.gen(function*() {
      const from = seed("original/selected.ts")
      const query = fs.glob("**/*.ts", { root })
      expect(yield* query).toEqual([from])
      const target = at("selected.ts")
      native.renameSync(from, target)
      expect(yield* query).toEqual([target])
    })
  ))

it.live("concurrent queries do not share exclusion lists", () =>
  tree(({ fs, root, seed }) =>
    Effect.gen(function*() {
      const x = seed("left/data.json"), y = seed("right/data.json")
      const [left, right] = yield* Effect.all([
        fs.glob("**/*.json", { root, exclude: ["right/**"] }),
        fs.glob("**/*.json", { root, exclude: ["left/**"] })
      ], { concurrency: 2 })
      expect(left).toEqual([x])
      expect(right).toEqual([y])
    })
  ))
