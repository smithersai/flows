// Retain Vitest's terminal reporter. A summary counts cases only from fresh per-package reports.
import assert from "node:assert/strict"
import { spawnSync, execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export function readCases(report, dir) {
  assert.equal(report.success, true, "Vitest did not succeed")
  const cases = []
  for (const file of report.testResults) {
    assert.equal(file.status, "passed", file.name)
    const path = relative(dir, file.name)
    assert.ok(path && !path.startsWith(".."), "Wrong package")
    for (const entry of file.assertionResults) {
      assert.ok(entry.fullName.trim(), "Unnamed test")
      assert.ok(["passed", "pending", "skipped", "todo"].includes(entry.status), entry.fullName)
      cases.push({ path, name: entry.fullName, status: entry.status })
    }
  }
  const passed = cases.filter(entry => entry.status === "passed").length
  assert.ok(passed, "No executed tests")
  assert.equal(report.numTotalTests, cases.length, "Incomplete case list")
  assert.equal(report.numPassedTests, passed, "Passed count mismatch")
  assert.equal(report.numFailedTests, 0, "Failures reported")
  return { passed, omitted: cases.length - passed, cases }
}

export function revision(cwd, expected) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
  const sha = git("rev-parse", "HEAD")
  assert.equal(sha, expected, "Different revision under test")
  assert.equal(git("status", "--porcelain", "--untracked-files=normal"), "", "Dirty test inputs")
  return { sha, tree: git("rev-parse", "HEAD^{tree}") }
}

function run() {
  const root = process.cwd()
  const { GITHUB_SHA: expected, GITHUB_STEP_SUMMARY: summary, FLOWS_EVIDENCE: evidence } = process.env
  const cmd = ["run", "test"]
  // npm_execpath may be the standalone pnpm binary. Only pass fixed arguments and our UUID.
  const test = () => spawnSync("pnpm", cmd, { stdio: "inherit", shell: process.platform === "win32" })
  if (!evidence) return test().status ?? 1
  assert.equal(process.argv.length, 2, "CI must run the full selection")
  const before = revision(root, expected)
  const packages = readdirSync("packages").filter(name => existsSync(join("packages", name, "package.json")))
  assert.ok(packages.length, "No packages selected")
  const filename = "coverage/ci-" + randomUUID() + ".json"
  cmd.push("--reporter=default", "--reporter=json", "--outputFile.json=" + filename)
  const result = test()
  assert.equal(result.status, 0, "Workspace test process failed")
  const suites = packages.map(name => {
    const dir = resolve("packages", name)
    return { name, ...readCases(JSON.parse(readFileSync(join(dir, filename), "utf8")), dir) }
  })
  assert.deepEqual(revision(root, expected), before)
  const run = { ...before, node: process.version, selection: cmd, suites }
  appendFileSync(evidence, JSON.stringify(run) + "\n", { flag: "wx" })
  if (summary) {
    const total = key => suites.reduce((n, s) => n + s[key], 0)
    appendFileSync(summary, [
      "### Workspace test evidence",
      "Tested commit `" + before.sha + "` and tree `" + before.tree + "`.",
      suites.length + " packages, " + total("passed") + " passed, " + total("omitted") + " skipped or pending.",
      "See the run artifact for individual cases. Build, browser and export checks are separate steps in verify.",
      ""
    ].join("\n\n"))
  }
  return 0
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = run()
