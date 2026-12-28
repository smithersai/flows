import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import ts from "typescript"
import { afterAll, describe, expect, it } from "vitest"

/**
 * Type-checks consumers against the published export map, which the workspace
 * never resolves through. The declarations are stubs that name their own
 * format, so this pins the manifest only; the build must emit the real ones.
 */
const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8")) as {
  readonly type: string
  readonly publishConfig: { readonly exports: unknown }
}
const directory = mkdtempSync(join(tmpdir(), "flows-package-exports-"))

afterAll(() => rmSync(directory, { recursive: true, force: true }))

const write = (path: string, contents: string): string => {
  const target = join(directory, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, contents)
  return target
}

const installed = "node_modules/@smthrs/flows"
write(
  `${installed}/package.json`,
  JSON.stringify({ name: "@smthrs/flows", type: manifest.type, exports: manifest.publishConfig.exports })
)
write(`${installed}/dist/cjs/package.json`, JSON.stringify({ type: "commonjs" }))
for (const format of ["esm", "cjs"]) {
  for (const entry of ["index", "NodeRuntime"]) {
    write(`${installed}/dist/${format}/${entry}.d.ts`, `export declare const format: "${format}"\n`)
  }
}

const consumer = (file: string, format: string): string =>
  write(
    file,
    `import { format as root } from "@smthrs/flows"
import { format as node } from "@smthrs/flows/NodeRuntime"
export const formats: ["${format}", "${format}"] = [root, node]
`
  )
const commonjs = consumer("consumer.cts", "cjs")
const esm = consumer("consumer.mts", "esm")

const diagnostics = (file: string, module: ts.ModuleKind): ReadonlyArray<string> => {
  const program = ts.createProgram([file], { module, noEmit: true, strict: true, types: [] })
  return ts.getPreEmitDiagnostics(program).map((diagnostic) =>
    `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`
  )
}

describe("published export map", () => {
  it.each([
    { name: "node16", module: ts.ModuleKind.Node16 },
    { name: "node18", module: ts.ModuleKind.Node18 }
  ])("gives each module format its own declarations under $name", ({ module }) => {
    expect(diagnostics(esm, module)).toEqual([])
    // TS1479 when `require` resolves to declarations scoped as ESM.
    expect(diagnostics(commonjs, module)).toEqual([])
  })
})

// The packed-package check with real dependencies is a release-time concern.
