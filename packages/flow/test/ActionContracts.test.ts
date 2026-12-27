import { Action } from "@smthrs/flow"
import { Effect, Schema } from "effect"
import { expect, it } from "vitest"

const decode = Schema.decodeUnknownSync(Action.FileBoundary)
const accepts = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownResult(Action.FileBoundary)({
    boundaryMode: "expected",
    readSet: [],
    writeSet: [],
    ...fields
  })._tag === "Success"
const tree = { _tag: "TreeArtifact", path: "out" }
const files = { _tag: "Glob", include: ["out/*.js"], exclude: ["out/legacy.js"] }
const input = { path: "input.ts", digest: "source-v1" }

it("a measured input may be rewritten by the same action", () => {
  expect(accepts({ readSet: [input], writeSet: [input.path] })).toBe(true)
})
it("a measured input may be consumed and removed", () => {
  expect(accepts({ readSet: [input], removes: [input.path] })).toBe(true)
})
it("a production glob can leave its explicitly excluded legacy output for removal", () => {
  expect(accepts({ writeSet: [files], removes: ["out/legacy.js"] })).toBe(true)
})
it("a literal write can reintroduce an overlap excluded from a glob", () => {
  expect(accepts({ writeSet: [files, "out/legacy.js"], removes: ["out/legacy.js"] })).toBe(false)
})
it("tree ownership includes the root path itself", () => {
  expect(accepts({ writeSet: [tree], removes: ["out"] })).toBe(false)
})
it("tree ownership ends at a segment boundary", () => {
  expect(accepts({ writeSet: [tree], removes: ["output/log.txt", "out.bak"] })).toBe(true)
})
it("a nested tree detects an overlapping removal in a mixed output list", () => {
  expect(accepts({ writeSet: ["docs.md", tree], removes: ["old", "out/build/map.json"] })).toBe(false)
})
it("the last removal must also be disjoint under expected mode", () => {
  expect(accepts({ writeSet: ["x"], removes: ["y", "z", "x"] })).toBe(false)
})
it("glob exclusions do not turn an entire output directory into a tree", () => {
  expect(accepts({ writeSet: [files], removes: ["out/view.css"] })).toBe(true)
})
it("a read glob can observe files removed by the action", () => {
  expect(accepts({ readSet: [files], removes: ["out/view.js"] })).toBe(true)
})
it("a measured-file object cannot serve as an output declaration", () => {
  expect(accepts({ writeSet: [input] })).toBe(false)
})
it("a tree declaration cannot substitute for a measured input", () => {
  expect(accepts({ readSet: [tree] })).toBe(false)
})
it("removals name individual paths rather than file-set objects", () => {
  expect(accepts({ removes: [files] })).toBe(false)
})
it("an explicit empty removal list stays present on decode", () => {
  expect(decode({ readSet: [], writeSet: [], boundaryMode: "hard", removes: [] }).removes).toStrictEqual([])
})
it("metadata without a boundary mode does not choose enforcement implicitly", () => {
  expect(() => decode({ readSet: [], writeSet: [] })).toThrow()
})
it("a read glob must select at least one pattern", () => {
  expect(accepts({ readSet: [{ ...files, include: [] }] })).toBe(false)
})
it("a measured read requires a digest even when a similar output exists", () => {
  expect(accepts({ readSet: [{ path: "file" }], writeSet: ["file"] })).toBe(false)
})

const parse = Schema.decodeUnknownSync(Action.CacheEnvironment)
it("a declared layerless environment stays distinct from an absent environment", () => {
  expect(parse({ layers: [], capabilities: {} })).toStrictEqual({ layers: [], capabilities: {} })
})
it("an empty capability grant stays explicit", () => {
  expect(parse({ layers: [], capabilities: { tasks: [] } }).capabilities.tasks).toStrictEqual([])
})
it("a blank layer cannot hide between versioned layers", () => {
  expect(() => parse({ layers: ["tool@1", "", "tool@2"], capabilities: {} })).toThrow()
})
it("a capability with a blank member invalidates the declaration", () => {
  expect(() => parse({ layers: [], capabilities: { docs: ["view", ""] } })).toThrow()
})
it("a capability cannot substitute a scalar for an ordered list", () => {
  expect(() => parse({ layers: [], capabilities: { docs: "view" } })).toThrow()
})
it("schema decoding preserves overlay order across repeated layer names", () => {
  const layers = ["runtime@2", "runtime@1", "runtime@2"]
  expect(parse({ layers, capabilities: {} }).layers).toStrictEqual(layers)
})
it("persisted capability grants do not infer absent layers", () => {
  expect(() => parse({ capabilities: { docs: ["view"] } })).toThrow()
})
it("a nested cache layer restores its caller's environment on return", () => {
  const outer = parse({ layers: ["outer"], capabilities: {} })
  const inner = parse({ layers: ["inner"], capabilities: {} })
  const result = Effect.runSync(
    Effect.gen(function*() {
      const before = yield* Action.CurrentCacheEnvironment
      const inside = yield* Action.CurrentCacheEnvironment.pipe(Effect.provide(Action.layerCacheEnvironment(inner)))
      return [before, inside, yield* Action.CurrentCacheEnvironment]
    }).pipe(Effect.provide(Action.layerCacheEnvironment(outer)))
  )
  expect(result).toEqual([outer, inner, outer])
})

it("all literal write and removal subsets obey set disjointness in both modes", () => {
  const paths = ["src/a", "src/b", "src/sub/file", "src/a.txt", "docs/β"]
  const select = (mask: number) => paths.filter((_, i) => (mask & (1 << i)) !== 0)
  let checked = 0
  for (const boundaryMode of ["hard", "expected"]) {
    for (let a = 0; a < 32; a++) {
      for (let b = 0; b < 32; b++) {
        const valid = accepts({ boundaryMode, writeSet: select(a), removes: select(b) })
        if (valid !== ((a & b) === 0)) throw new Error(JSON.stringify({ a, b, boundaryMode }))
        checked++
      }
    }
  }
  expect(checked).toBe(2048)
})
