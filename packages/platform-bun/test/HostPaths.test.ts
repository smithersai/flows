import { expect, it } from "@effect/vitest"
import { Effect, Path } from "effect"
import { host, workspace } from "./HostFixtures.ts"

it.effect("the host resolves paths with POSIX separators even for a backslash in a name", () =>
  host(Effect.gen(function*() {
    const path = yield* Path.Path
    expect(path.sep).toBe("/")
    expect(path.basename("/reports/a\\b.csv")).toBe("a\\b.csv")
  })))
it.effect("a report path retains the parent hierarchy when the final extension changes", () =>
  host(Effect.gen(function*() {
    const { file, path } = yield* workspace
    const parsed = path.parse(file("report.v2", "draft.en.md"))
    expect(path.format({ dir: parsed.dir, name: parsed.name, ext: ".html" })).toBe(file("report.v2", "draft.en.html"))
  })))
it.effect("a leading dot does not turn an entire document name into an extension", () =>
  host(Effect.gen(function*() {
    const path = yield* Path.Path
    expect(path.parse("/work/.notes")).toMatchObject({ base: ".notes", name: ".notes", ext: "" })
  })))
it.effect("the suffix argument can strip a compound archive extension", () =>
  host(Effect.gen(function*() {
    const path = yield* Path.Path
    expect(path.basename("/out/report.v2.tar.gz", ".tar.gz")).toBe("report.v2")
  })))
it.effect("the extension of a document does not come from a dotted directory", () =>
  host(Effect.gen(function*() {
    const path = yield* Path.Path
    expect(path.extname("draft.v1/README")).toBe("")
  })))
it.effect("relative links between sibling trees can be resolved from the source folder", () =>
  host(Effect.gen(function*() {
    const { path, file } = yield* workspace
    const from = file("docs", "pages"), to = file("media", "cover.jpg")
    const link = path.relative(from, to)
    expect(link).toBe("../../media/cover.jpg")
    expect(path.resolve(from, link)).toBe(to)
  })))
it.effect("a manifest referring to its own directory needs no relative segment", () =>
  host(Effect.gen(function*() {
    const { path, root } = yield* workspace
    expect(path.relative(root, path.join(root, "src", ".."))).toBe("")
  })))
it.effect("an absolute document selection replaces the earlier base during resolution", () =>
  host(Effect.gen(function*() {
    const { path, file } = yield* workspace
    expect(path.resolve(file("draft"), file("publish"), "index")).toBe(file("publish", "index"))
  })))
it.effect("relative normalization keeps parent segments that lack a preceding folder", () =>
  host(Effect.gen(function*() {
    const path = yield* Path.Path
    expect(path.normalize("reports/../../shared//images/")).toBe("../shared/images/")
  })))
it.effect("a root directory remains its own parent when walking upward", () =>
  host(Effect.gen(function*() {
    const path = yield* Path.Path
    const root = path.parse("/reports/jan").root
    expect(path.dirname(root)).toBe("/")
  })))
it.effect("optional empty report sections never add separators to a filesystem key", () =>
  host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    yield* fs.writeFileString(file("", "draft", ""), "a")
    expect(yield* fs.readFileString(file("draft"))).toBe("a")
  })))
it.effect("a file URL encodes literal spaces and a number sign without creating a fragment", () =>
  host(Effect.gen(function*() {
    const { file, path } = yield* workspace
    const url = yield* path.toFileUrl(file("issue #4"))
    expect(url.hash).toBe("")
    expect(url.pathname.endsWith("/issue%20%234")).toBe(true)
  })))
it.effect("a literal percent sequence survives a file URL round trip", () =>
  host(Effect.gen(function*() {
    const { file, path } = yield* workspace
    const target = file("tax%20rate.csv")
    expect(yield* path.fromFileUrl(yield* path.toFileUrl(target))).toBe(target)
  })))
it.effect("a file URL consumer can load a Unicode filename written by a path consumer", () =>
  host(Effect.gen(function*() {
    const { fs, file, path } = yield* workspace
    yield* fs.writeFileString(file("日記.md"), "notes")
    const base = yield* path.toFileUrl(file("index.md"))
    const name = yield* path.fromFileUrl(new URL("日記.md", base))
    expect(yield* fs.readFileString(name)).toBe("notes")
  })))
it.effect("a document selected by relative file URL resolves against its manifest", () =>
  host(Effect.gen(function*() {
    const { file, path } = yield* workspace
    const manifest = yield* path.toFileUrl(file("manifests", "current.json"))
    const target = yield* path.fromFileUrl(new URL("../reports/today.txt", manifest))
    expect(target).toBe(file("reports", "today.txt"))
  })))
it.effect("the path service returns a typed failure for a non-file document URL", () =>
  host(Effect.gen(function*() {
    const path = yield* Path.Path
    const failure = yield* Effect.flip(path.fromFileUrl(new URL("fixture://reports/doc")))
    expect(failure._tag).toBe("BadArgument")
  })))
it.effect("a normalized path and a raw dotted path address one stored file", () =>
  host(Effect.gen(function*() {
    const { fs, file, path, root } = yield* workspace
    yield* fs.makeDirectory(file("notes"))
    const raw = root + "/notes/.././draft"
    yield* fs.writeFileString(raw, "one")
    expect(yield* fs.readFileString(path.normalize(raw))).toBe("one")
  })))
it.effect("a directory listing can be joined back to the correct files without trimming names", () =>
  host(Effect.gen(function*() {
    const { fs, file, root } = yield* workspace
    yield* fs.writeFileString(file(" draft "), "spaced")
    yield* fs.writeFileString(file("draft"), "plain")
    const entries = (yield* fs.readDirectory(root)).sort()
    expect(yield* Effect.forEach(entries, (name) => fs.readFileString(file(name)))).toEqual(["spaced", "plain"])
  })))
it.effect("a canonical document name stays relative to its canonical workspace", () =>
  host(Effect.gen(function*() {
    const { fs, path, root, file } = yield* workspace
    yield* fs.writeFileString(file("meta.json"), "{}")
    expect(path.relative(yield* fs.realPath(root), yield* fs.realPath(file("meta.json")))).toBe("meta.json")
  })))
it.effect("the parent of a joined path can be created before the leaf exists", () =>
  host(Effect.gen(function*() {
    const { fs, file, path } = yield* workspace
    const leaf = file("2026", "12", "summary.md")
    yield* fs.makeDirectory(path.dirname(leaf), { recursive: true })
    yield* fs.writeFileString(leaf, "done")
    expect(yield* fs.readDirectory(file("2026", "12"))).toEqual([path.basename(leaf)])
  })))
