import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as P from "../src/BranchProjection.ts"
import { a, alice, b, bob, branch, change, cursor, entry, seq, serverFor, workspace } from "./replayFixtures.ts"

describe("Bounded replay models", () => {
  it("matches the sorted set of received events after every four-delivery history", () => {
    const events = [
      change(1),
      change(3, { name: "edit", target: "x" }),
      change(5, { name: "edit", target: "x" }),
      change(7)
    ]
    // Include the empty history and every prefix by checking each transition.
    for (let code = 0; code < 4 ** 4; code++) {
      let state = P.empty(branch)
      const received = new Set<number>()
      for (let i = 0; i < 4; i++) {
        const row = events[(code >> (2 * i)) & 3]!
        received.add(row.seq)
        state = P.apply(state, row)
        const history = [...received].sort((x, y) => x - y)
        const fields = history.filter((n) => n === 3 || n === 5)
        expect(state.seq).toBe(history.at(-1))
        expect(state.commands.map((c) => c.seq)).toEqual(history)
        expect(state.messages.map((m) => m.seq)).toEqual(history.filter((n) => n === 1 || n === 7))
        expect(state.fields.map((f) => f.seq)).toEqual(fields.slice(-1))
      }
    }
  })
  it("selects the same lexicographic maximum for every grouping of three field writes", () => {
    const domain = [0, 1, 2].flatMap((n) =>
      [alice, bob].map((participantId) => ({
        seq: seq(n),
        participantId,
        target: "title",
        value: participantId + n
      }))
    )
    for (const left of domain) {
      for (const middle of domain) {
        for (const right of domain) {
          const winner = [left, middle, right].sort((x, y) =>
            x.seq - y.seq || x.participantId.localeCompare(y.participantId)
          ).at(-1)
          expect(P.resolveField(P.resolveField(left, middle), right)).toEqual(winner)
          expect(P.resolveField(left, P.resolveField(middle, right))).toEqual(winner)
        }
      }
    }
  })
  it("matches a two-run page oracle for every sparse four-entry journal, initial cursor set and budget", async () => {
    const all = [entry(0), entry(2), entry(0, b), entry(2, b)]
    for (let mask = 0; mask < 16; mask++) {
      const rows = all.filter((_, i) => mask & (1 << i))
      const server = await Effect.runPromise(serverFor(rows, { ids: [b, a] }))
      for (let supplied = 0; supplied < 4; supplied++) {
        for (let limit = 1; limit <= 4; limit++) {
          const cursors = [a, b].filter((_, i) => supplied & (1 << i)).map((id) => cursor(0, id))
          const remaining = rows.filter((r) => !cursors.some((c) => c.runId === r.runId && r.seq <= c.afterSeq))
          const expected = remaining.slice(0, limit)
          const result = await Effect.runPromise(server.read({ scope: workspace, cursors, limit }))
          expect(result.entries).toEqual(expected)
          const positions = new Map(cursors.map((c) => [c.runId, c.afterSeq] as const))
          for (const row of expected) positions.set(row.runId, row.seq)
          expect(result.cursors).toEqual([...positions].map(([runId, afterSeq]) => ({ runId, afterSeq })))
          // Filling the budget on a alone leaves the final catalog run unvisited.
          expect(result.done).toBe(
            expected.length === remaining.length && !(expected.length === limit && expected.at(-1)?.runId === a)
          )
        }
      }
    }
  })
  it("keeps one applied action per command id for all submit/retry traces of length five", () => {
    for (let code = 0; code < 3 ** 5; code++) {
      const first = new Map<string, number>()
      let state = P.empty(branch)
      for (let n = 0; n < 5; n++) {
        const id = String(Math.floor(code / 3 ** n) % 3)
        if (!first.has(id)) first.set(id, n)
        state = P.apply(state, change(n, { commandId: id, target: "note" }))
      }
      expect(state.commands.map((c) => [c.commandId, c.seq])).toEqual([...first])
      expect(state.fields[0]?.seq).toBe(Math.max(...first.values()))
      expect(state.seq).toBe(4)
    }
  })
})
