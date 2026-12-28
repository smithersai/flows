import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const tsc = resolve(packageRoot, "node_modules/typescript/bin/tsc")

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

for (const file of filesWithExtension(resolve(packageRoot, "dist/cjs"), ".js")) {
  const source = readFileSync(file, "utf8")
  writeFileSync(
    file,
    source.replace(
      /(require\(["'](?:\.\.?\/)[^"']+)\.ts(["']\))/g,
      "$1.js$2"
    )
  )
}

// TypeScript reads a declaration's module format from the nearest package.json,
// so the CommonJS entry needs its own copies. Both trees sit at the same depth,
// which keeps the declaration maps' relative source paths valid.
const esmRoot = resolve(packageRoot, "dist/esm")
const cjsRoot = resolve(packageRoot, "dist/cjs")
for (const extension of [".d.ts", ".d.ts.map"]) {
  for (const file of filesWithExtension(esmRoot, extension)) {
    const target = resolve(cjsRoot, relative(esmRoot, file))
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(file, target)
  }
}

mkdirSync(resolve(packageRoot, "dist/cjs"), { recursive: true })
writeFileSync(resolve(packageRoot, "dist/cjs/package.json"), '{\n  "type": "commonjs"\n}\n')
