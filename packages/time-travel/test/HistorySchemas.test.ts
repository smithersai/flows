import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { ForkCreated } from "../src/Frame.ts"
import * as Store from "../src/TimeTravelStore.ts"
import { anchor, edge, frame } from "./HistoryFixtures.ts"

it("a fork marker can refer to the origin but never to a fractional offset", () => {
  const marker = { parentRunId: "r", childRunId: "child", forkJournalOffset: 0 }
  expect(Schema.is(ForkCreated)(marker)).toBe(true)
  expect(Schema.is(ForkCreated)({ ...marker, forkJournalOffset: 0.5 })).toBe(false)
})
it("an absent plan is supported while a blank plan is invalid", () => {
  expect(Schema.is(Store.Snapshot)(anchor(1))).toBe(true)
  expect(Schema.is(Store.Snapshot)({ ...anchor(1), planDigest: "" })).toBe(false)
})
it("attempt admission references require a nonnegative integer", () => {
  const valid = Schema.is(Store.AttemptRef)
  expect([-1, 0, 1.5, 2].map((attempt) => valid({ stepKeyDigest: "step", attempt }))).toEqual([
    false,
    true,
    false,
    true
  ])
})
it("an audit carries opaque diagnostics but requires a recovery status", () => {
  const audit = { id: "a", runId: "r", frame: frame(0), rateLimit: null, detail: ["last", 3] }
  expect(Schema.is(Store.Audit)({ ...audit, status: "failed" })).toBe(true)
  expect(Schema.is(Store.Audit)({ ...audit, status: "paused" })).toBe(false)
})
it("the archive result validates nested orphan coordinates", () => {
  expect(Schema.is(Store.ArchiveResult)({ archived: 0, orphaned: [edge("r", -1, "c", false)] })).toBe(false)
})
it("a successful fork carries human-readable disclosures only", () => {
  const fork = { runId: "c", edge: edge("r", 1, "c", false) }
  expect(Schema.is(Store.Fork)({ ...fork, warnings: ["may repeat"] })).toBe(true)
  expect(Schema.is(Store.Fork)({ ...fork, warnings: [{ message: "may repeat" }] })).toBe(false)
})
