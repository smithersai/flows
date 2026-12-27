import * as FileSet from "@smthrs/plan/FileSet"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"

const glob: FileSet.Glob = { _tag: "Glob", include: ["src/**/*.ts"], exclude: ["src/**/skip.ts"] }
const tree: FileSet.TreeArtifact = { _tag: "TreeArtifact", path: "dist" }

describe("FileSet", () => {
  it("constructs and expands named groups deterministically", () => {
    const group = FileSet.makeFilegroup("sources", ["a.ts", glob, tree])
    expect(FileSet.expand(["first", group])).toEqual(["first", "a.ts", glob, tree])
    expect(FileSet.expandReads(["first", { _tag: "Filegroup", name: "reads", entries: ["a.ts", glob] }]))
      .toEqual(["first", "a.ts", glob])
    expect(Schema.is(FileSet.Filegroup)(group)).toBe(true)
    expect(Schema.is(FileSet.ReadFilegroup)({ _tag: "Filegroup", name: "r", entries: [tree] })).toBe(false)
  })

  it("recognizes declarations without shape-sniffing strings", () => {
    expect(FileSet.isGlob(glob)).toBe(true)
    expect(FileSet.isGlob(tree)).toBe(false)
    expect(FileSet.isGlob(null)).toBe(false)
    expect(FileSet.isTreeArtifact(tree)).toBe(true)
    expect(FileSet.isTreeArtifact(glob)).toBe(false)
    expect(FileSet.isTreeArtifact("dist")).toBe(false)
  })

  it("implements segment-local star, recursive doublestar, and exclusions", () => {
    expect(FileSet.matchesPattern("src/*.ts", "src/a.ts")).toBe(true)
    expect(FileSet.matchesPattern("src/*.ts", "src/deep/a.ts")).toBe(false)
    expect(FileSet.matchesPattern("src/**/a.ts", "src/a.ts")).toBe(true)
    expect(FileSet.matchesPattern("src/**/a.ts", "src/deep/more/a.ts")).toBe(true)
    expect(FileSet.matchesPattern("src/**", "src/deep/a.ts")).toBe(true)
    expect(FileSet.matchesPattern("src\\*.ts", "src/a.ts")).toBe(true)
    expect(FileSet.matchesPattern("a+[x].ts", "a+[x].ts")).toBe(true)
    expect(FileSet.matchesGlob(glob, "src/a.ts")).toBe(true)
    expect(FileSet.matchesGlob(glob, "src/deep/skip.ts")).toBe(false)
    expect(FileSet.matchesGlob({ _tag: "Glob", include: ["*.ts"] }, "a.ts")).toBe(true)
  })

  it("canonicalizes every separator in a path", () => {
    expect(FileSet.canonical("dist\\same.js")).toBe("dist/same.js")
    expect(FileSet.canonical("dist\\js/lib\\main.js")).toBe("dist/js/lib/main.js")
  })
})

describe("FileSet.overlaps", () => {
  const nested: FileSet.TreeArtifact = { _tag: "TreeArtifact", path: "dist\\nested" }
  const scripts: FileSet.Glob = { _tag: "Glob", include: ["dist/*.js"] }
  const all: FileSet.Glob = { _tag: "Glob", include: ["**/*.ts"] }
  const cases: Array<[FileSet.Entry, FileSet.Entry, boolean]> = [
    ["a", "a", true],
    ["a", "b", false],
    ["dist\\same.js", "dist/same.js", true],
    ["dist\\other.js", "dist/same.js", false],
    ["dist\\same.js", scripts, true],
    ["dist\\nested\\same.js", scripts, false],
    ["src/a.ts", glob, true],
    ["src\\deep/skip.ts", glob, false],
    [glob, all, true],
    [tree, "dist/a.js", true],
    [nested, "dist/nested/a.js", true],
    [tree, nested, true],
    [tree, { _tag: "TreeArtifact", path: "dist/nested" }, true],
    [tree, { _tag: "TreeArtifact", path: "other" }, false],
    [tree, glob, true]
  ]

  it.each(cases)("compares %j and %j in both orders (overlap %s)", (left, right, expected) => {
    expect(FileSet.overlaps(left, right)).toBe(expected)
    expect(FileSet.overlaps(right, left)).toBe(expected)
  })
})

describe("FileSet.workspaceRelative", () => {
  // Aliases like "./a.txt" and "a.txt" name the same file but defeat
  // exact-string overlap checks. Both entry points must reject the alias.
  const valid = ["a.txt", "src/deep/b.ts", "src/**/*.ts", ".env", "a*b/c", "dir\\sub/file"]
  const invalid = ["/abs", "/absolute/**", "../up", "a/../b", "src/../secret", "./a.txt", "a//b", "a/", "C:/win"]

  it.each([...valid, ...invalid])("validates %j consistently through the predicate and schema", (path) => {
    const expected = valid.includes(path)
    expect(FileSet.workspaceRelative(path)).toBe(expected)
    expect(Schema.is(FileSet.Pattern)(path)).toBe(expected)
  })

  it("enforces relative paths when decoding entries", () => {
    expect(Schema.decodeUnknownResult(FileSet.Pattern)("./aliased.txt")._tag).toBe("Failure")
    expect(Schema.decodeUnknownResult(FileSet.Entry)("../escape")._tag).toBe("Failure")
    expect(Schema.decodeUnknownResult(FileSet.ReadEntry)("/absolute")._tag).toBe("Failure")
    expect(Schema.decodeUnknownResult(FileSet.Entry)("src/ok.ts")._tag).toBe("Success")
  })
})
