import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as P from "../src/BranchProjection.ts"
import * as B from "../src/BranchProtocol.ts"
import { alice, bob, branch, change, entry, other } from "./replayFixtures.ts"

const edit = (n: number, target = "title", args = "v" + n) => change(n, { name: "rename", target, args })
const fold = (...rows: ReturnType<typeof change>[]) => P.project(branch, rows)

describe("Collaborative history", () => {
  it("applies a targeted chat message to both views", () => {
    const result = fold(change(1, { target: "note", participantId: bob }))
    expect(result.messages).toEqual([{ commandId: "c1", participantId: bob, text: "text1", seq: 1 }])
    expect(result.fields).toEqual([{ target: "note", participantId: bob, value: "text1", seq: 1 }])
  })
  it("retains an untargeted workflow action without creating chat or fields", () => {
    const state = fold(change(1, { name: "workflow.pause" }))
    expect(state).toMatchObject({ commands: [{ name: "workflow.pause" }], messages: [], fields: [] })
  })
  it("allows an explicit empty edit to clear an earlier value", () => {
    expect(fold(edit(1), edit(2, "title", "")).fields).toEqual([{
      seq: 2,
      participantId: alice,
      target: "title",
      value: ""
    }])
  })
  it("treats a legacy targeted event with absent args as an empty edit", () => {
    const legacy = entry(8, B.branchRunId(branch), {
      commandId: "old",
      participantId: bob,
      name: "edit",
      target: "note"
    })
    expect(fold(legacy).fields).toMatchObject([{ value: "", target: "note", participantId: bob }])
  })
  it("does not trim whitespace or normalize line endings in chat", () => {
    const args = "  λ\r\n  "
    expect(fold(change(3, { args })).messages[0]?.text).toBe(args)
  })
  it("keeps identical messages from independent commands", () => {
    const result = fold(change(1, { args: "yes" }), change(2, { args: "yes" }))
    expect(result.messages.map((m) => m.commandId)).toEqual(["c1", "c2"])
  })
  it("keeps case-distinct field paths independent", () => {
    expect(fold(edit(2, "Title"), edit(3, "title")).fields.map((f) => f.target)).toEqual(["Title", "title"])
  })
  it("allows a late edit of an untouched field behind the chat cursor", () => {
    expect(fold(change(30), edit(4))).toMatchObject({ seq: 30, fields: [{ seq: 4, value: "v4" }] })
  })
  it("keeps a stale edit in the history without replacing the winning writer", () => {
    const result = fold(change(9, { name: "edit", target: "title", participantId: bob }), edit(2))
    expect(result.fields).toMatchObject([{ seq: 9, participantId: bob }])
    expect(result.commands.map((c) => c.seq)).toEqual([2, 9])
  })
  it("inserts a missing chat turn independently of interleaved edits", () => {
    const result = fold(change(5), edit(3), change(1), change(4))
    expect(result.messages.map((m) => m.seq)).toEqual([1, 4, 5])
    expect(result.commands.map((c) => c.seq)).toEqual([1, 3, 4, 5])
  })
  it("does not turn a retry with changed payload into a second edit", () => {
    const result = fold(edit(1), change(6, { commandId: "c1", target: "note", participantId: bob }))
    expect(result).toMatchObject({
      seq: 6,
      commands: [{ seq: 1 }],
      messages: [],
      fields: [{ target: "title", value: "v1" }]
    })
  })
  it("does not reserve a command id on undecodable input", () => {
    const result = fold(change(1, { args: 42 }), change(2, { commandId: "c1" }))
    expect(result.messages).toMatchObject([{ seq: 2, commandId: "c1" }])
  })
  it("does not let a malformed high-water event hide valid earlier commands", () => {
    const result = fold(change(30, { name: "" }), change(1))
    expect(result).toMatchObject({ seq: 30, messages: [{ seq: 1 }], commands: [{ seq: 1 }] })
  })
  it("discards older undecodable input without rolling back a good snapshot", () => {
    const state = fold(change(20))
    expect(P.apply(state, change(1, { target: 42 }))).toBe(state)
  })
  it("keeps the same command id available in each branch", () => {
    const foreign = entry(5, B.branchRunId(other), change(1).payload)
    const rows = [foreign, change(1)]
    expect(P.project(branch, rows).commands.map((c) => c.seq)).toEqual([1])
    expect(P.project(other, rows).commands.map((c) => c.seq)).toEqual([5])
  })
  it("takes the durable sequence rather than payload metadata", () => {
    const projected = fold(change(8, { seq: 99, branchId: other }))
    expect(projected.commands[0]?.seq).toBe(8)
    expect(projected.branchId).toBe(branch)
  })
  it("keeps previously emitted snapshots stable after a replacement", () => {
    const before = fold(edit(2))
    const after = P.apply(before, edit(9))
    expect(before.fields[0]?.value).toBe("v2")
    expect(before.commands).toHaveLength(1)
    expect(after.fields[0]?.value).toBe("v9")
  })
  it("keeps a previous winner on a complete sequence and participant tie", () => {
    const field = fold(edit(4)).fields[0]!
    expect(P.resolveField(field, { ...field, value: "retry" })).toEqual(field)
  })
  it("resumes a serialized snapshot with a partially overlapping page", () => {
    const first = fold(change(2), edit(5))
    const restored = Schema.decodeUnknownSync(Schema.fromJsonString(P.State))(JSON.stringify(first))
    const after = [change(2), edit(5), edit(8)].reduce(P.apply, restored)
    expect(after).toEqual(fold(change(2), edit(5), edit(8)))
  })
  it("consumes one-shot journal iterables", () => {
    const rows = [change(1), edit(2)]
    expect(P.project(branch, rows.values())).toEqual(fold(...rows))
  })
  it("preserves non-chat names that extend the reserved command", () => {
    const result = fold(change(1, { name: B.SayCommand + ".draft", target: "draft" }))
    expect(result).toMatchObject({ messages: [], fields: [{ target: "draft" }] })
  })
  it("uses the last write regardless of which command family edited a field", () => {
    const result = fold(edit(3), change(4, { name: "translate", target: "title", args: "Titre", participantId: bob }))
    expect(result.fields).toEqual([{ value: "Titre", participantId: bob, target: "title", seq: 4 }])
    expect(result.commands.map((c) => c.name)).toEqual(["rename", "translate"])
  })
})
