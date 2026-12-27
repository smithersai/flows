import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc")

const filesWithExtension = (directory, extension) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name)
    return entry.isDirectory() ? filesWithExtension(path, extension) : entry.name.endsWith(extension) ? [path] : []
  })

rmSync(resolve(packageRoot, "dist"), { recursive: true, force: true })
const declarationResult = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], {
  cwd: packageRoot,
  stdio: "inherit"
})
if (declarationResult.status !== 0) process.exit(declarationResult.status ?? 1)

await build({
  entryPoints: filesWithExtension(resolve(packageRoot, "src"), ".ts"),
  outbase: resolve(packageRoot, "src"),
  outdir: resolve(packageRoot, "dist/cjs"),
  format: "cjs",
  bundle: false,
  platform: "neutral",
  target: "es2022",
  sourcemap: true
})

// A declaration takes its module format from the nearest package.json.
// Effect is ESM-only. Use import resolution for its types even in the CJS
// declarations, including the inline import types inferred by TypeScript.
const esmRoot = resolve(packageRoot, "dist/esm")
for (const file of filesWithExtension(esmRoot, ".d.ts")) {
  const destination = resolve(packageRoot, "dist/cjs", relative(esmRoot, file))
  const declaration = readFileSync(file, "utf8")
    .replace(/^import \{ (.+) \} from "(effect(?:\/[^"]+)?)";$/gm, (_, names, module) =>
      `import type { ${names.replace(/\btype /g, "")} } from "${module}" with { "resolution-mode": "import" };`)
    .replace(/import\("(effect(?:\/[^"]+)?)"\)/g, 'import("$1", { with: { "resolution-mode": "import" } })')
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, declaration)
  copyFileSync(file + ".map", destination + ".map")
}

for (const file of filesWithExtension(resolve(packageRoot, "dist/cjs"), ".js")) {
  const source = readFileSync(file, "utf8")
  writeFileSync(file, source.replace(/(require\(["'](?:\.\.?\/)[^"']+)\.ts(["']\))/g, "$1.js$2"))
}

mkdirSync(resolve(packageRoot, "dist/cjs"), { recursive: true })
writeFileSync(resolve(packageRoot, "dist/cjs/package.json"), "{\n  \"type\": \"commonjs\"\n}\n")
