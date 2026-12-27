import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { submission } from "../src/BranchCommands.ts"
import * as P from "../src/BranchProjection.ts"
import * as B from "../src/BranchProtocol.ts"
import * as Wire from "../src/SyncProtocol.ts"
import { a, alice, branch, change, frame, single, workspace } from "./replayFixtures.ts"

const identity = { commandId: "comment" as B.CommandId, participantId: alice, name: "edit" }
const request = { scope: single, cursors: [] }

describe("Collaborative wire records", () => {
  it("round-trips nested branch names without splitting their path", () => {
    const nested = "team/docs/日本語" as B.BranchId
    expect(B.branchOfRunId(B.branchRunId(nested))).toBe(nested)
  })
  it("does not classify ordinary runs containing the branch marker", () => {
    expect(B.branchOfRunId(("test/" + B.branchRunId(branch)) as typeof a)).toBeNull()
  })
  it("fills both optional fields on a plain new submission", () => {
    expect(submission({ branchId: branch, ...identity })).toEqual(
      new B.CommandSubmission({ ...identity, branchId: branch, args: "", target: "" })
    )
  })
  it("distinguishes legacy replay defaults from required submission fields", () => {
    expect(Schema.decodeUnknownResult(B.CommandSubmission)({ ...identity, branchId: branch })._tag).toBe("Failure")
    expect(Schema.decodeUnknownSync(B.CommandEventPayload)(identity)).toMatchObject({ args: "", target: "" })
  })
  it("extracts a historical command identity without a complete display payload", () => {
    expect(Schema.decodeUnknownSync(B.CommandIdentity)({ commandId: "old", legacy: 1 })).toEqual(
      new B.CommandIdentity({ commandId: "old" as B.CommandId })
    )
  })
  it("requires a nonempty name but permits empty argument text", () => {
    const valid = { ...identity, args: "", target: "" }
    expect(Schema.decodeUnknownResult(B.CommandEventPayload)(valid)._tag).toBe("Success")
    expect(Schema.decodeUnknownResult(B.CommandEventPayload)({ ...valid, name: "" })._tag).toBe("Failure")
  })
  it("admits only canonical receipt statuses", () => {
    const receipt = { branchId: branch, commandId: "x", seq: 0 }
    const decode = Schema.decodeUnknownResult(B.CommandReceipt)
    expect(["admitted", "duplicate", "pending"].map((status) => decode({ ...receipt, status })._tag)).toEqual([
      "Success",
      "Success",
      "Failure"
    ])
  })
  it("distinguishes a participant at offset zero from an idle participant", () => {
    const participant = { branchId: branch, participantId: alice, displayName: "Alice", leaseExpiresAtMs: 50 }
    const decode = Schema.decodeUnknownSync(B.Participant)
    expect(decode({ ...participant, cursor: null }).cursor).toBeNull()
    expect(decode({ ...participant, cursor: { cardId: "draft", offset: 0 } }).cursor).toBeInstanceOf(B.Cursor)
  })
  it("requires a card and a whole nonnegative cursor position", () => {
    const decode = Schema.decodeUnknownResult(B.Cursor)
    for (const cursor of [{ cardId: "", offset: 0 }, { cardId: "doc", offset: -1 }, { cardId: "doc", offset: 0.5 }]) {
      expect(decode(cursor)._tag).toBe("Failure")
    }
  })
  it("accepts the initial projection position and rejects older positions", () => {
    const initial = P.empty(branch)
    expect(Schema.is(P.State)(initial)).toBe(true)
    expect(Schema.is(P.State)({ ...initial, seq: -2 })).toBe(false)
  })
  it("does not allow an untargeted command to masquerade as a stored field", () => {
    const state = P.project(branch, [change(1, { target: "title" })])
    expect(Schema.is(P.State)({ ...state, fields: [{ ...state.fields[0], target: "" }] })).toBe(false)
  })
})

describe("Read-only sync wire boundaries", () => {
  it("distinguishes zero subscription credit from a zero page limit", () => {
    expect(Schema.decodeUnknownResult(Wire.SubscribeRequest)({ ...request, credit: 0 })._tag).toBe("Success")
    expect(Schema.decodeUnknownResult(Wire.ReadRequest)({ ...request, limit: 0 })._tag).toBe("Failure")
  })
  it("requires integral delivery budgets for both operations", () => {
    expect(Schema.decodeUnknownResult(Wire.SubscribeRequest)({ ...request, credit: 1.5 })._tag).toBe("Failure")
    expect(Schema.decodeUnknownResult(Wire.ReadRequest)({ ...request, limit: 1.5 })._tag).toBe("Failure")
  })
  it("cannot send a projection's empty sentinel as an acknowledged cursor", () => {
    const cursors = [{ runId: a, afterSeq: P.empty(branch).seq }]
    expect(Schema.decodeUnknownResult(Wire.ReadRequest)({ scope: workspace, cursors, limit: 1 })._tag).toBe("Failure")
  })
  it("requires the run discriminator to include a run identifier", () => {
    expect(Schema.decodeUnknownResult(Wire.Scope)({ _tag: "Run" })._tag).toBe("Failure")
  })
  it("restores nested journal entries through the JSON frame codec", () => {
    const data = frame(0, 9, [2, 9])
    const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(Wire.Frame))(JSON.stringify(data))
    expect(decoded).toEqual(data)
    if (decoded._tag === "Entries") expect(decoded.entries[0]).toBeInstanceOf(data.entries[0]!.constructor)
  })
  it("requires an explicit completion flag even on empty read responses", () => {
    expect(Schema.decodeUnknownResult(Wire.ReadResponse)({ entries: [], cursors: [] })._tag).toBe("Failure")
  })
  it("accounts for escaped control characters and multibyte text on the wire", () => {
    // JSON quotes, escaped newline, escaped quote, lambda and a four-byte scalar.
    expect(Wire.encodedByteLength("\n\"λ😀")).toBe(12)
  })
})
