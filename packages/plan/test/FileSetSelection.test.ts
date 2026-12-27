import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import * as FileSet from "../src/FileSet.ts"

const tree = (path: string): FileSet.TreeArtifact => ({ _tag: "TreeArtifact", path })

describe("file selection", () => {
  it("an exclusion wins even if a second include selects the file by name", () => {
    const spec: FileSet.Glob = {
      _tag: "Glob",
      include: ["src/**/*.ts", "src/generated/api.ts"],
      exclude: ["src/generated/**"]
    }
    expect(FileSet.matchesGlob(spec, "src/generated/api.ts")).toBe(false)
    expect(FileSet.overlaps("src/generated/api.ts", spec)).toBe(false)
  })

  it("a later include can admit a separate file type", () => {
    const spec: FileSet.Glob = { _tag: "Glob", include: ["src/*.ts", "docs/**/*.md"] }
    expect(FileSet.matchesGlob(spec, "docs/nested/index.md")).toBe(true)
    expect(FileSet.matchesGlob(spec, "docs/nested/index.ts")).toBe(false)
  })

  it("exclusions from multiple directories are combined", () => {
    const spec: FileSet.Glob = { _tag: "Glob", include: ["**/*.ts"], exclude: ["dist/**", "**/tmp/**"] }
    const candidates = ["dist/index.ts", "a/tmp/file.ts", "src/index.ts", "src/tmp.ts"]
    expect(candidates.filter((p) => FileSet.matchesGlob(spec, p))).toEqual(["src/index.ts", "src/tmp.ts"])
  })

  it("a glob without includes is rejected while an empty exclusion list is valid", () => {
    expect(Schema.is(FileSet.Glob)({ _tag: "Glob", include: [] })).toBe(false)
    expect(Schema.is(FileSet.Glob)({ _tag: "Glob", include: ["src/**"], exclude: [] })).toBe(true)
  })

  it("an explicit name in a glob matches the complete workspace path only", () => {
    const spec: FileSet.Glob = { _tag: "Glob", include: ["file.txt"] }
    expect(FileSet.matchesGlob(spec, "dir/file.txt")).toBe(false)
    expect(FileSet.matchesGlob(spec, "file.txt.old")).toBe(false)
    expect(FileSet.matchesGlob(spec, "file.txt")).toBe(true)
  })

  it("dotted filenames can be selected by an ordinary wildcard", () => {
    expect(FileSet.matchesPattern("docs/*.md", "docs/.index.md")).toBe(true)
  })

  it("a question mark is a literal rather than a single-character glob", () => {
    expect(FileSet.matchesPattern("notes?.md", "notes1.md")).toBe(false)
    expect(FileSet.matchesPattern("notes?.md", "notes?.md")).toBe(true)
  })

  it("brace alternatives and pipes stay literal in a declared path", () => {
    const pattern = "src/{one|two}.ts"
    expect(FileSet.matchesPattern(pattern, "src/one.ts")).toBe(false)
    expect(FileSet.matchesPattern(pattern, pattern)).toBe(true)
  })

  it("a double star embedded within a segment cannot span folders", () => {
    expect(FileSet.matchesPattern("src/a**b.ts", "src/a/b.ts")).toBe(false)
    expect(FileSet.matchesPattern("src/a**b.ts", "src/alpha-b.ts")).toBe(true)
  })

  it("two independent recursive gaps can have different depths", () => {
    const pattern = "src/**/test/**/case.ts"
    expect(FileSet.matchesPattern(pattern, "src/test/unit/nested/case.ts")).toBe(true)
    expect(FileSet.matchesPattern(pattern, "src/a/b/test/case.ts")).toBe(true)
    expect(FileSet.matchesPattern(pattern, "src/a/testing/case.ts")).toBe(false)
  })

  it("multiple stars in one segment preserve the literal pieces in order", () => {
    const pattern = "lib/*one*two*.ts"
    expect(FileSet.matchesPattern(pattern, "lib/a-one-and-two.ts")).toBe(true)
    expect(FileSet.matchesPattern(pattern, "lib/two-one.ts")).toBe(false)
  })

  it("matches Windows-spelled exclusions against normalized output paths", () => {
    const spec: FileSet.Glob = { _tag: "Glob", include: ["src/**"], exclude: ["src\\cache\\**"] }
    expect(FileSet.overlaps(spec, "src\\cache\\index.ts")).toBe(false)
    expect(FileSet.overlaps(spec, "src\\cache.ts")).toBe(true)
  })
})

describe("declaration schemas", () => {
  const glob: FileSet.Glob = { _tag: "Glob", include: ["src/**"], exclude: ["src/tmp/**"] }
  const cases: Array<[string, unknown, boolean, boolean]> = [
    ["a valid glob", glob, true, true],
    ["an invalid second include", { ...glob, include: [...glob.include, "../outside"] }, false, false],
    ["an invalid second exclusion", { ...glob, exclude: ["src/tmp/**", "src\\..\\outside"] }, false, false],
    ["a tree output", tree("dist"), false, true],
    ["an invalid tree root", tree("dist/../outside"), false, false]
  ]

  it.each(cases)("validates %s directly and inside a mixed group", (_, entry, readable, writable) => {
    const group = { _tag: "Filegroup", name: "files", entries: ["README.md", entry] }
    for (const declaration of [entry, group]) {
      expect(Schema.is(FileSet.ReadDeclaration)(declaration)).toBe(readable)
      expect(Schema.is(FileSet.Declaration)(declaration)).toBe(writable)
    }
  })
})

describe("tree ownership and grouping", () => {
  it("the tree root itself is a claimed path", () => {
    expect(FileSet.overlaps(tree("dist"), "dist")).toBe(true)
  })

  it("common prefix alone is not enough to claim a sibling tree", () => {
    const output = tree("dist")
    expect(FileSet.overlaps(output, "distribution/a.ts")).toBe(false)
    expect(FileSet.overlaps(output, tree("dist-old"))).toBe(false)
  })

  it("an exact ancestor path does not claim a nested tree", () => {
    expect(FileSet.overlaps("build", tree("build/client"))).toBe(false)
    expect(FileSet.overlaps(tree("build"), tree("build/client"))).toBe(true)
  })

  it("unrelated globs conservatively conflict without concrete filenames", () => {
    const left: FileSet.Glob = { _tag: "Glob", include: ["a/*.js"] }
    const right: FileSet.Glob = { _tag: "Glob", include: ["b/*.ts"] }
    expect(FileSet.overlaps(left, right)).toBe(true)
  })

  it("empty groups contribute no synthetic entry when expanding writes", () => {
    const group = FileSet.makeFilegroup("empty", [])
    expect(FileSet.expand(["first", group, "last"])).toEqual(["first", "last"])
  })

  it("filegroups are expanded by occurrence even when names repeat", () => {
    const a = FileSet.makeFilegroup("bundle", ["one", "two"])
    const b = FileSet.makeFilegroup("bundle", ["three"])
    expect(FileSet.expand([a, b, a])).toEqual(["one", "two", "three", "one", "two"])
  })

  it("group boundaries do not deduplicate explicitly repeated read entries", () => {
    const group: FileSet.ReadFilegroup = { _tag: "Filegroup", name: "assets", entries: ["logo", "style"] }
    expect(FileSet.expandReads(["logo", group, "style"])).toEqual(["logo", "logo", "style", "style"])
  })

  it("the schema rejects nested filegroups instead of silently leaving one unexpanded", () => {
    const child = FileSet.makeFilegroup("inner", ["file"])
    expect(Schema.is(FileSet.Declaration)({ _tag: "Filegroup", name: "outer", entries: [child] })).toBe(false)
  })
})
