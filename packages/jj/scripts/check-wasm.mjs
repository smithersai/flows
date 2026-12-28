/**
 * Check the browser asset through its public package export without executing it.
 *
 * @since 0.1.0
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

// packages/jj/wasm/flows_jj.wasm at the flows-proto revision linked in README.md.
const expected = "3a14db0ee4e381c4b37c3920e3a82b2dd5e8dffa00cc4acd8b0c398d1c21e54f"
const bytes = readFileSync(new URL(import.meta.resolve("@smthrs/jj/wasm/flows_jj.wasm")))
assert.ok(WebAssembly.validate(bytes), "flows_jj.wasm is invalid WebAssembly")
assert.equal(createHash("sha256").update(bytes).digest("hex"), expected, "flows_jj.wasm differs from flows-proto")
console.log("Verified flows_jj.wasm")
