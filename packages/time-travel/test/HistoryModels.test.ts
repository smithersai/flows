import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { make } from "../src/MemoryTimeTravelStore.ts"
import { anchor, decision, edge, frame, owner, started } from "./HistoryFixtures.ts"

const run = Effect.runSync
const seed = Number(process.env.HISTORY_SEED ?? 20261227) >>> 0
function random(offset: number) {
  let state = (seed + offset) >>> 0
  return (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 4294967296) * max)
  }
}

it("every subset of six decisions splits into a retained prefix and disjoint archive at every cut", () => {
  for (let mask = 0; mask < 64; mask++) {
    const records = Array.from({ length: 6 }, (_, i) => decision(i, i)).filter((r) => mask & (1 << r.seq))
    for (let seq = 0; seq <= 6; seq++) {
      const store = make({ records })
      run(store.archiveAndTruncate("r", frame(seq), [], owner))
      const { records: kept, archived } = store.state()
      expect([...kept, ...archived]).toEqual(records)
      expect(kept.every((r) => r.seq <= seq) && archived.every((r) => r.seq > seq)).toBe(true)
    }
  }
})

it("every attachment pattern in a depth-five chain stops at the first detached edge", () => {
  for (let mask = 0; mask < 32; mask++) {
    const edges = Array.from({ length: 5 }, (_, i) => edge(String(i), 1, String(i + 1), Boolean(mask & (1 << i))))
    const stop = edges.findIndex((e) => !e.attached)
    const store = make({ edges: [...edges].reverse() })
    expect(run(store.descendants("0", frame(0)))).toEqual({
      attached: stop < 0 ? edges : edges.slice(0, stop),
      detached: stop < 0 ? [] : edges.slice(stop, stop + 1)
    })
  }
})

it("all five-row lineage assignments agree with a backward lookup for every frame", () => {
  for (let mask = 0; mask < 32; mask++) {
    const records = Array.from({ length: 5 }, (_, i) => decision(i, i, mask & (1 << i) ? "root" : "side"))
    const store = make({ records })
    for (const lineage of ["root", "side"]) {
      for (let seq = 0; seq < 5; seq++) {
        const expected = [...records].reverse().find((r) => r.seq <= seq && r.lineageId === lineage)
        expect(run(store.stateAt("r", frame(seq, lineage)))).toBe(expected?.seq.toString())
      }
    }
  }
})

it("all pairs of fork and truncate coordinates preserve a detached child's original state", () => {
  const records = Array.from({ length: 6 }, (_, seq) => decision(seq, seq))
  for (let fork = 0; fork < 6; fork++) {
    for (let cut = 0; cut < 6; cut++) {
      const store = make({ records })
      const child = run(store.createFork("r", frame(fork)))
      const archive = run(store.archiveAndTruncate("r", frame(cut), [], owner))
      expect(archive.orphaned).toEqual(fork > cut ? [child.edge] : [])
      expect(run(store.stateAt(child.runId, frame(6)))).toBe(String(fork))
      expect(run(store.stateAt("r", frame(6)))).toBe(String(cut))
    }
  }
})

it("seeded anchor corrections agree with a per-lineage last-write index", () => {
  const next = random(1)
  const store = make()
  const index = new Map<string, string>()
  for (let i = 0; i < 128; i++) {
    const lineage = String(next(3)), seq = next(12)
    run(store.recordSnapshot(anchor(seq, "v" + i, lineage)))
    index.set(lineage + "/" + seq, "v" + i)
    const at = next(15)
    let cursor = at
    while (cursor >= 0 && !index.has(lineage + "/" + cursor)) cursor--
    expect(run(store.snapshotAt("r", frame(at, lineage)))?.changeId).toBe(index.get(lineage + "/" + cursor))
    expect(store.state().snapshots).toHaveLength(index.size)
  }
})

it("seeded out-of-order attempts preserve chronological first occurrences", () => {
  const next = random(2)
  const records = Array.from({ length: 80 }, (_, seq) => started(seq, "s" + next(4), next(6)))
  const store = make({ records: [...records].reverse() })
  for (let seq = 0; seq < records.length; seq++) {
    const prefix = records.slice(0, seq + 1).map((r) => JSON.stringify(r.payload))
    expect(run(store.attemptsAt("r", frame(seq))).map((r) => JSON.stringify(r))).toEqual([...new Set(prefix)])
  }
})

it("seeded repeated cuts account for each coordinate once regardless of order", () => {
  const next = random(3)
  const records = Array.from({ length: 60 }, (_, i) => decision(i, i))
  const store = make({ records })
  let head = records.length - 1
  for (let i = 0; i < 32; i++) {
    const at = next(60)
    const result = run(store.archiveAndTruncate("r", frame(at), [], owner))
    expect(result.archived).toBe(Math.max(0, head - at))
    head = Math.min(head, at)
    const archived = store.state().archived.map((r) => r.seq).sort((a, b) => a - b)
    expect(archived).toEqual(records.slice(head + 1).map((r) => r.seq))
  }
})

it("seeded branching from arbitrary earlier children never regains omitted rows", () => {
  const next = random(4)
  const store = make({ records: Array.from({ length: 20 }, (_, i) => decision(i, i)) })
  const runs = [{ runId: "r", head: 19 }]
  for (let i = 0; i < 32; i++) {
    const parent = runs[next(runs.length)]!
    const cut = next(parent.head + 1)
    const { runId } = run(store.createFork(parent.runId, frame(cut)))
    runs.push({ runId, head: cut })
  }
  for (const { runId, head } of runs) {
    expect(run(store.stateAt(runId, frame(19)))).toBe(String(head))
    expect(store.state().records.filter((r) => r.runId === runId)).toHaveLength(head + 1)
  }
})
