import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

describe("published exports", () => {
  it.each([
    [".", "index"],
    ["./*", "*"]
  ])("pairs %s with declarations in the format each condition loads", async (entry, stem) => {
    // Under `"type": "module"`, `dist/esm` declarations are ESM. A `node16`
    // CommonJS consumer needs the `dist/cjs` copy, whose nested manifest marks
    // it as CommonJS.
    const manifest = JSON.parse(await readFile(resolve(import.meta.dirname, "../package.json"), "utf8"))
    expect(manifest.publishConfig.exports[entry]).toEqual({
      import: { types: `./dist/esm/${stem}.d.ts`, default: `./dist/esm/${stem}.js` },
      require: { types: `./dist/cjs/${stem}.d.ts`, default: `./dist/cjs/${stem}.js` }
    })
  })
})
