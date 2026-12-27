import * as Journal from "@smthrs/journal/Journal"
import type { Input, Seq, SourceSeq } from "@smthrs/journal/JournalEvent"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import * as Boundary from "../src/EffectBoundary.ts"
import { entry, owner } from "./HistoryFixtures.ts"

const run = Effect.runSync
const description: Boundary.Description = {
  id: "render",
  kind: "render.frame",
  tier: "sealed",
  runId: "r",
  lineageId: "root",
  owner,
  sourceId: "screen",
  sourceSeq: 5
}
function capture(fields: Partial<Boundary.Description>, value: unknown) {
  const records: Input[] = []
  const journal = Journal.makeNoop({
    emitDurable: (input) =>
      Effect.sync(() => {
        records.push(input)
        return { _tag: "Accepted" as const, seq: records.length as Seq, sourceSeq: records.length as SourceSeq }
      })
  })
  run(
    Boundary.guard({ ...description, ...fields }, Effect.succeed(value)).pipe(
      Effect.provideService(Journal.Journal, journal)
    )
  )
  return records
}
const event = (seq: number, patch: Record<string, unknown> = {}, version = 1) =>
  entry(seq, Boundary.eventType, {
    version,
    effect: {
      id: "render",
      kind: "render.frame",
      tier: "sealed",
      status: "succeeded",
      runId: "r",
      lineageId: "root",
      ...patch
    }
  })

describe("boundary emission", () => {
  it("uses the last available pair of safe source coordinates", () => {
    const start = Number.MAX_SAFE_INTEGER - 1
    expect(capture({ sourceSeq: start }, "ok").map((e) => e.sourceSeq)).toEqual([start, start + 1])
  })
  it("retains legacy scalar metadata under upstream on both rows", () => {
    expect(capture({ metadata: 0 }, true).map((e) => e.meta)).toMatchObject([{ upstream: 0 }, { upstream: 0 }])
  })
  it("refreshes stale lineage and cache metadata while preserving adapter annotations", () => {
    const metadata = { lineageId: "old", cacheKey: "before", adapter: { name: "local" } }
    const emitted = capture({ metadata, cacheKey: "active" }, true)
    for (const e of emitted) {
      expect(e.meta).toMatchObject({ lineageId: "root", cacheKey: "active", adapter: metadata.adapter })
    }
    expect(metadata.cacheKey).toBe("before")
  })
  it("replaces an incoming progress label with each actual stage", () => {
    const records = capture({ metadata: { timeTravel: { status: "stale" } } }, true)
    expect(records.map((e) => e.meta)).toMatchObject([
      { timeTravel: { status: "intended", effectId: "render" } },
      { timeTravel: { status: "succeeded", effectId: "render" } }
    ])
  })
  it("omits void output even from terminal evidence", () => {
    const records = capture({}, undefined)
    expect(records).toHaveLength(2)
    for (const e of records) expect(e.payload).not.toHaveProperty("effect.output")
  })
  it("distinguishes explicit null success from an absent result", () => {
    const records = capture({}, null)
    expect(records[0]!.payload).not.toHaveProperty("effect.output")
    expect(records[1]!.payload).toHaveProperty("effect.output", null)
  })
  it("records a zero-indexed attempt and its nonce across both stages", () => {
    for (const e of capture({ attempt: 0, nonce: "first" }, false)) {
      expect(e.payload).toMatchObject({ effect: { attempt: 0, nonce: "first" } })
    }
  })
  it("keeps adapter metadata outside the durable effect payload", () => {
    for (const e of capture({ metadata: { hint: "display" } }, true)) {
      expect(e.meta).toMatchObject({ hint: "display" })
      expect(e.payload).not.toHaveProperty("effect.metadata")
    }
  })
})

describe("boundary projection", () => {
  it("the journal coordinate supersedes a seq supplied in the payload", () => {
    expect(run(Boundary.decodeEntry(event(12, { seq: 2 })))?.seq).toBe(12)
  })
  it("an unsupported version is skipped during inspection but stops durable recovery", () => {
    const future = event(8, {}, 2)
    expect(Boundary.fromEntry(future)).toBeUndefined()
    expect(run(Effect.flip(Boundary.decodeEntry(future)))).toMatchObject({
      code: "invalid",
      message: expect.stringContaining("e-8")
    })
  })
  it("a fractional attempt cannot be mistaken for a completed retry", () => {
    expect(run(Effect.flip(Boundary.decodeEntry(event(5, { attempt: 1.5 })))).code).toBe("invalid")
  })
  it("a blank compensation descriptor is distinct from one omitted", () => {
    expect(Boundary.fromEntry(event(0, { compensation: "" }))).toBeUndefined()
    expect(Boundary.fromEntry(event(0))).not.toHaveProperty("compensation")
  })
  it("accepts additive producer fields without extending the normalized record", () => {
    const decoded = run(Boundary.decodeEntry(event(1, { presentation: { icon: 3 } })))
    expect(decoded).toStrictEqual(Boundary.fromEntry(event(1)))
  })
  it("keeps distinct ids for repeated operations of a single kind", () => {
    const effects = run(Boundary.fromEntries([event(1), event(3, { id: "again" })]))
    expect(effects.map((e) => e.id)).toEqual(["render", "again"])
  })
  it("an uncertain retry does not inherit stale output from the earlier attempt", () => {
    const effects = run(
      Boundary.fromEntries([event(1, { output: 42, attempt: 0 }), event(5, { status: "unknown", attempt: 1 })])
    )
    expect(effects).toMatchObject([{ status: "unknown", attempt: 1 }])
    expect(effects[0]).not.toHaveProperty("output")
  })
  it("an invalid intermediate row cannot be masked by a later success", () => {
    const log = [event(1, { status: "intended" }), event(3, { durableBoundary: "yes" }), event(4)]
    expect(run(Effect.flip(Boundary.fromEntries(log))).message).toContain("e-3")
  })
})
