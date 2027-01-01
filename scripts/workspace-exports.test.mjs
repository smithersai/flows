// Check the published export maps against the actual workspace build.
// Run with pnpm run test:exports after pnpm run build.
import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { join, matchesGlob, relative, resolve, sep } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../packages/", import.meta.url))
const json = (file) => JSON.parse(readFileSync(file, "utf8"))
const packages = readdirSync(root)
  .map((name) => join(root, name))
  .filter((dir) => existsSync(join(dir, "package.json")))
  .map((dir) => ({ dir, manifest: json(join(dir, "package.json")) }))
  .filter(({ manifest }) => !manifest.private)

assert.ok(packages.length > 0, "No publishable packages found")

test("the README installs the published Node SDK with its matching Effect peer", () => {
  // The published guide pins these together. This checkout's Effect RC is incompatible.
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
  const command = readme.match(/^pnpm add .+$/m)?.[0]
  assert.ok(command, "Missing pnpm install example")
  const specs = command.split(/\s+/).slice(2).filter((arg) => !arg.startsWith("-"))
  assert.deepEqual(specs.sort(), [
    "@smthrs/flows@1.0.0-rc.31",
    "@smthrs/platform-node@1.0.0-rc.31",
    "effect@4.1.1"
  ])
})

test("a package name identifies a single workspace", () => {
  const names = new Set()
  for (const { dir, manifest } of packages) {
    assert.ok(manifest.name, dir)
    assert.ok(!names.has(manifest.name), `Duplicate package name ${manifest.name} in ${dir}`)
    names.add(manifest.name)
  }
})

test("every package exposes its root and manifest in both the checkout and release", () => {
  for (const { manifest: pkg } of packages) {
    for (const map of [pkg.exports, pkg.publishConfig?.exports]) {
      assert.ok(map?.["."], pkg.name)
      assert.equal(map["./package.json"], "./package.json", pkg.name)
    }
  }
})

test("public aliases and blocked subpaths agree before and after publication", () => {
  for (const { manifest: pkg } of packages) {
    const published = pkg.publishConfig.exports
    assert.deepEqual(Object.keys(published).sort(), Object.keys(pkg.exports).sort(), pkg.name)
    for (const [key, target] of Object.entries(pkg.exports)) {
      assert.equal(published[key] === null, target === null, pkg.name + " " + key)
    }
  }
})

test("each explicitly exported development entry points to a source file or asset", () => {
  for (const { dir, manifest: pkg } of packages) {
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (target === null || key.includes("*")) continue
      assert.equal(typeof target, "string", pkg.name + " " + key)
      assert.ok(statSync(resolve(dir, target)).isFile(), pkg.name + " " + key)
    }
  }
})

// The workspace uses one catch-all ./* plus explicit aliases and exclusions.
// Check every source file that the catch-all actually exposes. A named alias
// can intentionally use a directory index instead of the wildcard expansion.
function entries({ dir, manifest: pkg }) {
  const map = pkg.publishConfig.exports
  const direct = Object.entries(map).filter(([key, value]) => value !== null && !key.includes("*"))
  if (!map["./*"]) return direct
  assert.equal(pkg.exports["./*"], "./src/*.ts", pkg.name)
  const src = join(dir, "src")
  const exclusions = Object.keys(map).filter((key) => key.includes("*") && map[key] === null)
  for (const file of readdirSync(src, { recursive: true })) {
    if (!file.endsWith(".ts") || file.endsWith(".d.ts")) continue
    const stem = file.slice(0, -3).split(sep).join("/")
    const key = "./" + stem
    if (Object.hasOwn(map, key)) continue
    if (exclusions.some((pattern) => {
      const [prefix, suffix] = pattern.split("*")
      return key.startsWith(prefix) && key.endsWith(suffix)
    })) continue
    const expand = (value) => typeof value === "string"
      ? value.replaceAll("*", () => stem)
      : Object.fromEntries(Object.entries(value).map(([condition, next]) => [condition, expand(next)]))
    direct.push([key, expand(map["./*"])])
  }
  return direct
}

const modules = []
const assets = []
for (const pkg of packages) {
  for (const [key, value] of entries(pkg)) {
    const entry = { ...pkg, key, value, label: pkg.manifest.name + " " + key }
    if (typeof value === "string") assets.push(entry)
    else modules.push(entry)
  }
}

function output(entry, target, extension) {
  assert.equal(typeof target, "string", entry.label)
  assert.ok(target.startsWith("./dist/") && target.endsWith(extension), entry.label + " " + target)
  const path = resolve(entry.dir, target)
  assert.ok(statSync(path).isFile(), path)
  assert.ok(statSync(path).size > 0, "Empty build output " + path)
}

test("every ESM import resolves to a built JavaScript file", () => {
  for (const entry of modules) {
    const route = entry.value.import
    output(entry, route?.default ?? route, ".js")
  }
})

test("every CommonJS require resolves to a built JavaScript file", () => {
  for (const entry of modules) {
    const route = entry.value.require
    output(entry, route?.default ?? route, ".js")
  }
})

test("both shared and format-specific declaration targets exist", () => {
  for (const entry of modules) {
    for (const format of ["import", "require"]) {
      const route = entry.value[format]
      output(entry, route?.types ?? entry.value.types, ".d.ts")
    }
  }
})

test("CommonJS output retains its module boundary inside ESM packages", () => {
  for (const { dir, manifest: pkg } of packages) {
    assert.equal(pkg.type, "module", pkg.name)
    assert.equal(json(join(dir, "dist/cjs/package.json")).type, "commonjs", pkg.name)
  }
})

test("asset exports still point to the source asset after publication", () => {
  for (const { dir, manifest, key, value, label } of assets) {
    assert.equal(value, manifest.exports[key], label)
    assert.ok(statSync(resolve(dir, value)).isFile(), label)
  }
})

function* targets(value) {
  if (typeof value === "string") yield value
  else for (const next of Object.values(value)) yield* targets(next)
}

test("the package files list includes public outputs, assets and CommonJS markers", () => {
  for (const entry of [...modules, ...assets]) {
    for (const target of targets(entry.value)) {
      if (target === "./package.json") continue
      const file = relative(entry.dir, resolve(entry.dir, target))
      assert.ok(entry.manifest.files.some((glob) => matchesGlob(file, glob)), entry.label + " " + file)
    }
  }
  for (const { manifest: pkg } of packages) {
    assert.ok(pkg.files.some((glob) => matchesGlob("dist/cjs/package.json", glob)), pkg.name)
  }
})
