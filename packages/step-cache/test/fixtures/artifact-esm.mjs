import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import * as Effect from "effect/Effect"
import * as root from "../../dist/esm/index.js"
import * as CacheStore from "../../dist/esm/CacheStore.js"

assert.strictEqual(root.CacheStore.CacheStore, CacheStore.CacheStore)
assert.strictEqual(root.CacheStore.CacheStoreError, CacheStore.CacheStoreError)

const encoded = Effect.runSync(CacheStore.encodeCanonical({ b: 2, a: 1 }, "result"))
assert.equal(encoded, '{"a":1,"b":2}')

// Keep the pnpm patch reproducible. Only the directory name in esbuild's
// source comments differs between pnpm patch --edit-dir change and this build.
const manifest = new URL(import.meta.resolve("@smthrs/canonical/package.json"))
const entry = import.meta.resolve("@smthrs/canonical")
assert.equal(entry, import.meta.resolve("@smthrs/canonical/Canonical"))
const result = await build({
  absWorkingDir: fileURLToPath(new URL(".", manifest)),
  entryPoints: ["src/index.ts"],
  bundle: true,
  packages: "external",
  platform: "neutral",
  format: "esm",
  target: "es2022",
  write: false
})
const runtime = await readFile(new URL(entry), "utf8")
assert.equal(runtime.replaceAll("// change/src/", "// src/"), result.outputFiles[0].text)
