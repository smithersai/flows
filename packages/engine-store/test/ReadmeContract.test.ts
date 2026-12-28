/**
 * Compare the README with the public barrels without loading the engine.
 *
 * @since 0.1.0
 */
import { readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8")
const api = read("../README.md").split("## Public API")[1]?.split("\n## ")[0] ?? ""
const rows = [...api.matchAll(/^\| +`(\w+)` +\| (.+)\|$/gm)]
const description = (name: string) => rows.find((row) => row[1] === name)?.[2] ?? ""

const reExports = (file: string) => {
  const source = ts.createSourceFile(file, read(`../src/${file}`), ts.ScriptTarget.Latest)
  const names: Array<string> = []
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue
    const clause = statement.exportClause
    if (!clause) throw new Error(`Expected explicit re-exports in ${file}`)
    if (ts.isNamespaceExport(clause)) {
      names.push(clause.name.text)
    } else {
      for (const item of clause.elements) {
        if (!item.isTypeOnly) names.push(item.name.text)
      }
    }
  }
  return names.sort()
}

describe("README public API", () => {
  it("lists each root namespace exactly once", () => {
    expect(rows.map((row) => row[1]).sort()).toEqual(reExports("index.ts"))
  })

  it("lists the stable errors in the Errors row", () => {
    const documented = [...description("Errors").matchAll(/`(\w+)`/g)].map((match) => match[1])
    expect(documented.sort()).toEqual(reExports("Errors.ts"))
  })

  it("names the standard owner identity constructor", () => {
    expect(description("OwnerIdentity")).toContain("`makeIncarnation(pid, crypto)`")
    expect(description("OwnerIdentity")).not.toContain("`makeDefault`")
  })

  it("documents the runtime provided by the layer and its Crypto requirement", () => {
    expect(description("EngineStore")).toContain("`FlowRuntime`")
    expect(description("EngineStore")).not.toContain("`EngineCompositionError`")
    expect(api.match(/`EngineStore\.layer` requires ([^.]+)/)?.[1]).toContain("`Crypto`")
  })
})
