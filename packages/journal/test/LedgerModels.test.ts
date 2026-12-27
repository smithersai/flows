import { expect } from "@effect/vitest"
import { Effect } from "effect"
import type { RunId } from "../src/JournalEvent.ts"
import { auto, check, event, other, page, run, save, seq, trim, withHistory } from "./LedgerFixtures.ts"

const seed = Number(process.env.FC_SEED ?? 20261227) >>> 0
function random(offset: number) {
  let value = (seed + offset) >>> 0
  return (max: number) => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0
    return Math.floor(value / 4294967296 * max)
  }
}

check("all five-step producer schedules maintain independent source clocks", (j) =>
  Effect.gen(function*() {
    for (let mask = 0; mask < 32; mask++) {
      const id = ("schedule" + mask) as RunId
      const counts = [0, 0]
      for (let i = 0; i < 5; i++) {
        const who = (mask >> i) & 1
        const receipt = yield* j.emitDurableUnfenced(auto(String(who), id))
        expect([receipt.seq, receipt.sourceSeq]).toEqual([i, counts[who]])
        counts[who] = counts[who]! + 1
      }
    }
  }))

check("every four-operation commit pattern publishes exactly the committed subsequence", (j) =>
  Effect.gen(function*() {
    for (let mask = 0; mask < 16; mask++) {
      const id = ("pattern" + mask) as RunId
      const expected = []
      for (let i = 0; i < 4; i++) {
        const op = j.emitDurableUnfenced(event(i, "p", id))
        if (mask & (1 << i)) {
          yield* j.transact(op)
          expected.push(i)
        } else {
          yield* Effect.flip(j.transact(op.pipe(Effect.andThen(Effect.fail("cancel")))))
        }
      }
      expect((yield* page(j, id)).entries.map((e) => e.sourceSeq)).toEqual(expected)
    }
  }))

withHistory(
  "all cursor and compaction floor pairs follow the inclusive retention boundary",
  (j) =>
    Effect.gen(function*() {
      for (let floor = 0; floor < 6; floor++) {
        yield* save(j, floor)
        yield* trim(j, floor)
        for (let cursor = -1; cursor <= 6; cursor++) {
          const read = j.entries({ runId: run, limit: 6, ...(cursor === -1 ? {} : { after: seq(cursor) }) })
          if (cursor < floor - 1) {
            expect(yield* Effect.flip(read)).toMatchObject({ code: "compacted", checkpointSeq: floor })
          } else {
            expect((yield* read).entries.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5].filter((n) => n > cursor))
          }
        }
      }
    })
)

check("seeded producer retries map to their first canonical coordinates", (j) =>
  Effect.gen(function*() {
    const next = random(1)
    const seen = new Map<string, number>()
    for (let i = 0; i < 80; i++) {
      const input = event(next(7), "p" + next(3))
      const key = input.sourceId + "/" + input.sourceSeq
      const receipt = yield* j.emitDurableUnfenced(input)
      if (seen.has(key)) expect(receipt).toMatchObject({ _tag: "Duplicate", seq: seen.get(key) })
      else {
        expect(receipt._tag).toBe("Accepted")
        seen.set(key, receipt.seq)
      }
    }
    expect((yield* page(j)).entries.map((e) => e.seq)).toEqual([...seen.values()])
  }))

check(
  "seeded mixed-channel allocations agree with a per-run producer model after flushes",
  (j) =>
    Effect.gen(function*() {
      const next = random(2)
      const expected = new Map<RunId, string[]>([[run, []], [other, []]])
      for (let i = 0; i < 48; i++) {
        const id = next(2) ? run : other
        const producer = "p" + next(4)
        const rows = expected.get(id)!
        const input = auto(producer, id)
        const receipt = yield* (next(2) ? j.emitLossy(input) : j.emitDurableUnfenced(input))
        expect([receipt.seq, receipt.sourceSeq]).toEqual([rows.length, rows.filter((p) => p === producer).length])
        rows.push(producer)
        yield* j.flush
      }
      for (const [id, sources] of expected) expect((yield* page(j, id)).entries.map((e) => e.sourceId)).toEqual(sources)
    })
)

withHistory(
  "seeded checkpoint corrections preserve the newest coordinate and latest revision there",
  (j) =>
    Effect.gen(function*() {
      const next = random(3)
      const revisions = new Map<number, number>()
      for (let revision = 0; revision < 32; revision++) {
        const n = next(6)
        yield* save(j, n, { revision })
        revisions.set(n, revision)
        const highest = Math.max(...revisions.keys())
        expect(yield* j.latestCheckpoint(run)).toMatchObject({
          _tag: "Some",
          value: { seq: highest, state: { revision: revisions.get(highest) } }
        })
      }
    })
)
