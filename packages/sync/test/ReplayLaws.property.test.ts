import { Effect, Schema } from "effect"
import { FastCheck as fc } from "effect/testing"
import { describe, expect, it } from "vitest"
import * as P from "../src/BranchProjection.ts"
import * as B from "../src/BranchProtocol.ts"
import * as Wire from "../src/SyncProtocol.ts"
import { a, alice, b, bob, branch, change, entry, serverFor, workspace } from "./replayFixtures.ts"

const params = {
  numRuns: Number(process.env.FC_NUM_RUNS ?? 100),
  seed: Number(process.env.FC_SEED ?? 20260814),
  interruptAfterTimeLimit: 20000,
  markInterruptAsFailure: true
} satisfies fc.Parameters<unknown>
const trace = fc.array(
  fc.record({
    target: fc.constantFrom("", "title", "owner", "note"),
    args: fc.string({ maxLength: 40 }),
    participantId: fc.constantFrom(alice, bob),
    name: fc.constantFrom(B.SayCommand, "edit")
  }),
  { maxLength: 25 }
)

describe("Generated collaboration replay", () => {
  it("matches a per-target register and ordered chat model under reverse delivery", () => {
    fc.assert(
      fc.property(trace, (events) => {
        const rows = events.map((event, i) => change(i, event))
        const state = P.project(branch, rows.reverse())
        const winners = new Map<string, number>()
        events.forEach((e, i) => {
          if (e.target) winners.set(e.target, i)
        })
        expect(state.fields).toEqual(
          [...winners.keys()].sort().map((target) => {
            const seq = winners.get(target)!
            const event = events[seq]!
            return { target, seq, value: event.args, participantId: event.participantId }
          })
        )
        expect(state.messages.map((m) => m.text)).toEqual(
          events.filter((e) => e.name === B.SayCommand).map((e) => e.args)
        )
      }),
      params
    )
  })
  it("preserves repeated partial pages around a JSON checkpoint", () => {
    fc.assert(
      fc.property(trace, fc.nat({ max: 25 }), (events, split) => {
        const rows = events.map((e, i) => change(i, e))
        const checkpoint = P.project(branch, rows.slice(0, split))
        const restored = Schema.decodeUnknownSync(Schema.fromJsonString(P.State))(JSON.stringify(checkpoint))
        expect(rows.slice(Math.max(0, split - 3)).reduce(P.apply, restored)).toEqual(P.project(branch, rows))
      }),
      params
    )
  })
  it("does not advance a branch from interleaved workspace noise", () => {
    fc.assert(
      fc.property(trace, (events) => {
        const rows = events.map((e, i) => change(i, e))
        const mixed = rows.flatMap((row, i) => [row, entry(100 + i, b, row.payload)])
        expect(P.project(branch, mixed)).toEqual(P.project(branch, rows))
      }),
      params
    )
  })
  it("agrees with UTF-8 JSON buffer sizes for generated command documents", () => {
    fc.assert(
      fc.property(trace, (events) => {
        expect(Wire.encodedByteLength(events)).toBe(Buffer.byteLength(JSON.stringify(events), "utf8"))
      }),
      params
    )
  })
  it("recovers the full two-run history using variable page sizes and sparse sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { maxLength: 20 }),
        fc.integer({ min: 1, max: 8 }),
        async (bits, limit) => {
          const rows = bits.map((isA, n) => entry(2 * n, isA ? a : b))
          const server = await Effect.runPromise(serverFor(rows, { ids: [b, a] }))
          let cursors: Wire.WorkspaceCursor = []
          const seen = []
          for (let i = 0; i <= rows.length; i++) {
            const page = await Effect.runPromise(server.read({ scope: workspace, limit, cursors }))
            expect(page.entries.length).toBeLessThanOrEqual(limit)
            seen.push(...page.entries)
            if (page.done) {
              expect(seen).toEqual([...rows.filter((r) => r.runId === a), ...rows.filter((r) => r.runId === b)])
              return
            }
            expect(page.cursors).not.toEqual(cursors)
            cursors = page.cursors
          }
          throw new Error("Page count exceeded the finite journal bound")
        }
      ),
      params
    )
  })
})
