/**
 * Compile consumer programs against the release exports. The workspace exports
 * point at TypeScript sources and never exercise the installed declarations.
 *
 * @since 0.1.0
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"

const root = resolve(import.meta.dirname, "..")
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc")

const run = (cwd: string, ...args: Array<string>) => {
  const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 25_000 })
  expect(result.status, result.error?.message ?? result.stdout + result.stderr).toBe(0)
}

it("type-checks and runs ESM and CommonJS consumers of the root and both subpaths", () => {
  // Build an isolated copy so a concurrent workspace build owns its own dist.
  const fixture = mkdtempSync(join(root, ".package-test-"))
  try {
    const installed = join(fixture, "node_modules/@smthrs/capability")
    mkdirSync(installed, { recursive: true })
    for (const entry of ["tsconfig.json", "src", "scripts"]) {
      cpSync(join(root, entry), join(installed, entry), { recursive: true })
    }
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    writeFileSync(
      join(installed, "package.json"),
      JSON.stringify({ ...manifest, exports: manifest.publishConfig.exports })
    )
    writeFileSync(join(fixture, "package.json"), "{}")
    run(installed, "scripts/build.mjs")

    const source = `
import { Capability } from "@smthrs/capability"
import { make } from "@smthrs/capability/Capability"
import * as Permission from "@smthrs/capability/Permission"

const value: Capability.Capability = make("fs:read", "file")
const error: Permission.PermissionError = Permission.permissionDenied(value, "no")
if (Permission.formatError(error) !== "permission_denied: fs:read:file: no") throw new Error("wrong rendering")
`
    writeFileSync(join(fixture, "consumer.mts"), source)
    writeFileSync(
      join(fixture, "consumer.cts"),
      source + `
import api = require("@smthrs/capability")
if (api.Capability.format(value) !== "fs:read:file") throw new Error("wrong namespace")
`
    )
    // Node16 catches CJS-to-ESM declaration imports that NodeNext permits.
    // Check dependencies too, since Effect itself publishes ESM-only types.
    const compilerOptions = { module: "node16", target: "es2022", strict: true, types: ["node"], skipLibCheck: false }
    const files = ["consumer.mts", "consumer.cts"]
    writeFileSync(join(fixture, "tsconfig.json"), JSON.stringify({ compilerOptions, files }))
    run(fixture, tsc, "-p", "tsconfig.json")
    run(fixture, "consumer.mjs")
    run(fixture, "consumer.cjs")
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
