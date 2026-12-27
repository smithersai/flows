import { describe, expect, it } from "vitest"
import { Effects } from "../src/index.ts"

const effects = (options: Partial<Effects.MakeOptions> = {}) =>
  Effects.make({
    reads: [],
    writes: [],
    mode: "hermetic",
    onConflict: "serialize",
    ...options
  })
const writes = (...paths: string[]) => effects({ writes: paths })

describe("Effect declarations", () => {
  it("consumes one-shot path sources before callers reuse them", () => {
    const iterator = ["b", "a", "b"].values()
    expect(effects({ reads: iterator }).reads).toEqual(["a", "b"])
    expect(iterator.next().done).toBe(true)
  })
  it("isolates declarations from later changes to the path list", () => {
    const paths = ["docs"]
    const declared = effects({ reads: paths, writes: paths })
    paths.push("build")
    expect(declared).toMatchObject({ reads: ["docs"], writes: ["docs"] })
  })
  it("distinguishes omitted tiers from explicit sealed metadata", () => {
    expect(effects()).not.toHaveProperty("tier")
    expect(effects({ tier: "sealed" })).toHaveProperty("tier", "sealed")
  })
  it("keeps conflict policy when sealing an irreversible declaration", () => {
    expect(Effects.sealed(effects({ onConflict: "fail", tier: "irreversible" }))).toEqual(
      effects({ onConflict: "fail", tier: "sealed" })
    )
  })
  it("normalizes raw declarations at the sealing boundary", () => {
    const sealed = Effects.sealed({ ...effects(), writes: ["z", "z", "a"] })
    expect(sealed.writes).toEqual(["a", "z"])
  })
})

describe("Resource matching", () => {
  it("keeps exact file prefixes distinct", () => {
    expect(Effects.covers("file", "file.bak")).toBe(false)
  })
  it("distinguishes a directory itself from its recursive contents", () => {
    expect(Effects.covers("docs/**", "docs")).toBe(false)
    expect(Effects.covers("docs/**", "docs/en/index.md")).toBe(true)
  })
  it("accepts empty suffixes on a prefix wildcard", () => {
    expect(Effects.covers("report*", "report")).toBe(true)
  })
  it("treats interior stars as text instead of expanding arbitrary globs", () => {
    expect(Effects.covers("src/*/index", "src/lib/index")).toBe(false)
    expect(Effects.covers("src/*/index", "src/*/index")).toBe(true)
  })
  it("matches arbitrary nested paths with the global wildcard", () => {
    expect(Effects.covers("*", "packages/a/src/index.ts")).toBe(true)
  })
})

describe("Envelope refinement", () => {
  it("does not exchange read permissions for write permissions", () => {
    expect(Effects.narrow(effects({ reads: ["src/**"] }), writes("src/a"))).toEqual({
      ok: false,
      code: "effect_outside_envelope",
      paths: ["src/a"]
    })
  })
  it("checks reads independently even under a global write scope", () => {
    expect(Effects.narrow(writes("*"), effects({ reads: ["docs"] }))).toMatchObject({ ok: false, paths: ["docs"] })
  })
  it("sorts combined diagnostics and reports each escaped path once", () => {
    expect(Effects.narrow(effects(), effects({ reads: ["z", "d"], writes: ["a", "z"] }))).toMatchObject({
      paths: ["a", "d", "z"]
    })
  })
  it("reports path violations before a mode change", () => {
    expect(Effects.narrow(effects(), effects({ mode: "expected", reads: ["x"] }))).toMatchObject({
      code: "effect_outside_envelope"
    })
  })
  it("reports mode violations before a tier change", () => {
    expect(Effects.narrow(effects(), effects({ mode: "expected", tier: "compensable" }))).toMatchObject({
      code: "effect_mode_widening"
    })
  })
  it("permits narrower wildcard scopes without permitting their inverse", () => {
    const broad = writes("src/**")
    const tight = writes("src/test/**")
    expect(Effects.narrow(broad, tight)).toEqual({ ok: true })
    expect(Effects.narrow(tight, broad)).toMatchObject({ ok: false, paths: ["src/**"] })
  })
  it("does not combine individual grants into a wildcard grant", () => {
    expect(Effects.narrow(writes("a1", "a2"), writes("a*"))).toMatchObject({ ok: false, paths: ["a*"] })
  })
})

describe("Overlap projection", () => {
  it("excludes read-write intersections from writer conflicts", () => {
    expect(Effects.overlaps(effects({ reads: ["*"], writes: ["dist"] }), effects({ reads: ["dist"], writes: ["src"] })))
      .toEqual([])
  })
  it("returns the narrower scope for nested prefix patterns", () => {
    expect(Effects.overlaps(writes("src/**"), writes("src/lib*"))).toEqual(["src/lib*"])
  })
  it("coalesces repeated matches through multiple scopes", () => {
    expect(Effects.overlaps(writes("*", "a*", "app"), writes("app", "api"))).toEqual(["api", "app"])
  })
})
