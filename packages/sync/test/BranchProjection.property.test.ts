/**
 * Compare incremental delivery against the document implied by the set of
 * canonical journal rows seen so far, including holes and redeliveries.
 *
 * @since 0.1.0
 */
import { JournalEvent } from "@smthrs/journal"
import { FastCheck } from "effect/testing"
import { describe, expect, it } from "vitest"
import * as BranchProjection from "../src/BranchProjection.ts"
import * as BranchProtocol from "../src/BranchProtocol.ts"

const branchId = "replay" as BranchProtocol.BranchId
const runId = BranchProtocol.branchRunId(branchId)
const foreignRun = BranchProtocol.branchRunId("other" as BranchProtocol.BranchId)

const row = FastCheck.record({
  kind: FastCheck.constantFrom("command", "command", "command", "legacy", "foreign", "unrelated", "malformed"),
  participantId: FastCheck.constantFrom("alice", "bob"),
  name: FastCheck.constantFrom(BranchProtocol.SayCommand, "branch.rename"),
  args: FastCheck.string({ unit: "binary", maxLength: 24 }),
  target: FastCheck.constantFrom("", "title", "note", "É", "😀")
})

const rows = FastCheck.array(row, { minLength: 1, maxLength: 20 }).map((values) =>
  values.map(({ args, kind, name, participantId, target }, index) => {
    const seq = index as JournalEvent.Seq
    const commandId = `c-${index}` as BranchProtocol.CommandId
    const core = { commandId, participantId: participantId as BranchProtocol.ParticipantId, name }
    const payload = kind === "legacy" ? core : { ...core, args, target }
    const entry = new JournalEvent.Entry({
      runId: kind === "foreign" ? foreignRun : runId,
      seq,
      eventId: `event-${index}`,
      sourceId: BranchProtocol.commandSourceId(commandId),
      sourceSeq: BranchProtocol.commandSourceSeq,
      emittedAtMs: 100 - index,
      eventType: kind === "unrelated" ? "flows/engine/step" : BranchProtocol.CommandEvent,
      payload: kind === "malformed" ? { ...payload, args: null } : payload,
      meta: null
    })
    const command = kind === "command"
      ? { seq, ...core, args, target }
      : kind === "legacy"
      ? { seq, ...core, args: "", target: "" }
      : undefined
    return { entry, command }
  })
)

// One journal sequence per command id. A transport can duplicate a row but
// cannot give it a new canonical position.
const deliveries = rows.chain((canonical) => {
  const copies = [...canonical, ...canonical]
  return FastCheck.shuffledSubarray(copies, { minLength: copies.length })
})

const reference = (seen: ReadonlyMap<number, BranchProjection.AppliedCommand | undefined>) => {
  const seqs = [...seen.keys()].sort((a, b) => a - b)
  const commands = seqs.flatMap((seq) => seen.get(seq) ?? [])
  const messages = commands
    .filter((command) => command.name === BranchProtocol.SayCommand)
    .map(({ args, commandId, participantId, seq }) => ({ seq, commandId, participantId, text: args }))
  const winners = new Map<string, BranchProjection.Field>()
  for (const { args, participantId, seq, target } of commands) {
    if (target !== "") winners.set(target, { target, value: args, seq, participantId })
  }
  const fields = [...winners.keys()].sort().map((target) => winners.get(target))
  return { branchId, seq: seqs.at(-1) ?? -1, commands, messages, fields }
}

describe("branch projection replay", () => {
  it("matches canonical order at every prefix of a shuffled, duplicated delivery", () => {
    FastCheck.assert(
      FastCheck.property(deliveries, (frames) => {
        const seen = new Map<number, BranchProjection.AppliedCommand | undefined>()
        let state = BranchProjection.empty(branchId)
        let expected = reference(seen)
        for (const { command, entry } of frames) {
          const next = BranchProjection.apply(state, entry)
          expect(state).toEqual(expected)
          if (entry.runId === runId) seen.set(entry.seq, command)
          expected = reference(seen)
          expect(next).toEqual(expected)
          state = next
        }
      }),
      {
        numRuns: Number(process.env.FC_NUM_RUNS ?? 100),
        seed: Number(process.env.FC_SEED ?? 20260814),
        interruptAfterTimeLimit: 20_000,
        markInterruptAsFailure: true
      }
    )
  })
})
