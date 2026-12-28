import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { readCases, revision } from "./test-workspace.mjs"

test("rejects empty, inconsistent and failed results and distinguishes skipped tests", () => {
  const sample = (status = "passed") => ({
    success: true, numTotalTests: 2, numPassedTests: 1, numFailedTests: 0,
    testResults: [{ name: "/p/test.ts", status: "passed", assertionResults: [
      { fullName: "reads", status }, { fullName: "writes", status: "pending" }
    ] }]
  })
  assert.equal(readCases(sample(), "/p").omitted, 1)
  assert.throws(() => readCases(sample("skipped"), "/p"), /No executed/)
  assert.throws(() => readCases(sample("failed"), "/p"), /reads/)
  assert.throws(() => readCases(sample(), "/q"), /Wrong package/)
  assert.throws(() => readCases({ ...sample(), testResults: [] }, "/p"), /No executed/)
  assert.throws(() => readCases({ ...sample(), numPassedTests: 2 }, "/p"), /mismatch/)
})

test("pins the revision and rejects dirty inputs including staged changes", t => {
  const dir = mkdtempSync(join(tmpdir(), "flows-inputs-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim()
  git("init", "-q")
  git("-c", "user.name=Tests", "-c", "user.email=tests@example.org", "commit", "--allow-empty", "-m", "fixture")
  const expected = git("rev-parse", "HEAD")
  assert.equal(revision(dir, expected).tree, git("rev-parse", "HEAD^{tree}"))
  assert.throws(() => revision(dir, "0".repeat(40)), /Different revision/)
  writeFileSync(join(dir, "change"), "new")
  assert.throws(() => revision(dir, expected), /Dirty/)
  git("add", "change")
  assert.throws(() => revision(dir, expected), /Dirty/)
})
