// Exercise the source entry points in docs/architecture/browser-support.md.
// Use the bundler and the external canonical package pinned by the SDK.
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const sdk = createRequire(new URL("../packages/flows/package.json", import.meta.url))
const { build } = sdk("esbuild")

const BROWSER_SAFE = [
  "artifacts", "capability", "crypto", "database", "engine", "engine-store",
  "flow", "flows", "jj", "journal", "kernel", "keys", "observability", "plan",
  "platform-browser", "run-store", "sandbox", "step-cache", "sync", "time-travel",
  "jj/browser/BrowserJj", "platform-browser/BrowserHost", "canonical"
]
const NODE_ONLY = {
  "platform-node": "node:child_process",
  "platform-bun": "node:fs",
  "kernel/test/TestHost": "node:assert",
  "jj/node/NodeJj": "node:child_process",
  "jj/bun/BunJj": "node:child_process",
  "database/node/NodeDatabase": "node:sqlite",
  "database/test/TestDatabase": "node:sqlite",
  "journal/test/TestJournal": "node:sqlite",
  "run-store/test/TestRunStore": "node:sqlite",
  "step-cache/test/TestCacheStore": "node:sqlite",
  "flows/NodeRuntime": "node:sqlite"
}

function bundle(name) {
  const [pkg, ...path] = name.split("/")
  const entry = name === "canonical"
    ? sdk.resolve("@smthrs/canonical")
    : `packages/${pkg}/src/${path.join("/") || "index"}.ts`
  return build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format: "esm",
    logLevel: "silent",
    write: false
  })
}

for (const name of BROWSER_SAFE) {
  await bundle(name)
  console.log("Browser bundle OK:", name)
}
for (const [name, builtin] of Object.entries(NODE_ONLY)) {
  try {
    await bundle(name)
  } catch (error) {
    // A missing dependency or syntax error must never pass a negative check.
    const messages = error.errors?.map(({ text }) => text) ?? []
    if (!messages.includes(`Could not resolve "${builtin}"`) ||
        !messages.every((text) => text.startsWith('Could not resolve "node:'))) throw error
    console.log("Expected Node dependency:", name, builtin)
    continue
  }
  throw new Error(`${name} bundled for the browser despite its documented dependency on ${builtin}`)
}
console.log(`Checked ${BROWSER_SAFE.length} browser and ${Object.keys(NODE_ONLY).length} Node-only entry points.`)
