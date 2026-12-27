import { Flow } from "@smthrs/flow"
import { Exit, Schema } from "effect"
import { expect, it } from "vitest"

const outcome = Schema.decodeUnknownSync(Flow.Outcome)
const round = Schema.toCodecJson(Flow.Result({ success: Schema.Number, error: Schema.String }))
const restore = Schema.decodeUnknownSync(round)
const park = (reason: unknown) => ({ _tag: "Park", reason })
const to = (flow: unknown, payload: unknown) => ({ _tag: "To", flow, payload })
const done = (value: unknown) => ({ _tag: "Done", value })
const stored = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

it("a completed null result remains an explicit value", () => {
  expect(outcome(done(null))).toStrictEqual(done(null))
})
it("a result that looks like another outcome stays data", () => {
  const payload = park({ reason: "quota" })
  expect(outcome(done(payload))).toStrictEqual(done(payload))
})
it("completion keeps a false result after a JSON round trip", () => {
  expect(outcome(stored(done(false)))).toStrictEqual(done(false))
})
it("a continuation retains an ordered payload containing null slots", () => {
  const next = to("next", [0, null, 2])
  expect(outcome(stored(next))).toStrictEqual(next)
})
it("a continuation target must be a string even if its payload is valid", () => {
  expect(Flow.isOutcome(to(4, { id: 1 }))).toBe(false)
})
it("a continuation without a payload cannot be replayed", () => {
  expect(Flow.isOutcome({ _tag: "To", flow: "next" })).toBe(false)
})
it("a wake time of zero is preserved for an immediately due timer", () => {
  const input = park({ reason: "timer", wakeAt: 0 })
  expect(outcome(input)).toStrictEqual(input)
})
it("a parked event retains both deadline and named wake marker", () => {
  const input = park({ reason: "event", token: "ready", wakeAt: 1234 })
  expect(outcome(stored(input))).toStrictEqual(input)
})
it("an omitted deadline remains absent in a parked event", () => {
  const value = outcome(park({ reason: "event", token: "item" }))
  expect(value._tag === "Park" && Object.hasOwn(value.reason, "wakeAt")).toBe(false)
})
it("a text timestamp cannot masquerade as a timer deadline", () => {
  expect(Flow.isOutcome(park({ reason: "timer", wakeAt: "42" }))).toBe(false)
})
it("a null deadline differs from omitting the timer", () => {
  expect(Flow.isOutcome(park({ reason: "timer", wakeAt: null }))).toBe(false)
})
it("a numeric wake marker cannot silently become a string", () => {
  expect(Flow.isOutcome(park({ reason: "event", token: 5 }))).toBe(false)
})
it("a flat reason cannot replace the structured waiting annotation", () => {
  expect(Flow.isOutcome(park("event"))).toBe(false)
})
it("a target named Handoff is data while the outer tag remains To", () => {
  expect(outcome(to("Handoff", null))).toEqual(to("Handoff", null))
})
it("a settled handoff is a runtime result and cannot be dispatched as an author outcome", () => {
  const result = new Flow.Handoff({ flow: "next", payload: {} })
  expect(Flow.isResult(result)).toBe(true)
  expect(Flow.isOutcome(result)).toBe(false)
})
it("a parked outcome is still awaiting interpretation", () => {
  expect(Flow.isResult(outcome(park({ reason: "pending" })))).toBe(false)
})
it("a stored handoff reconstructs the public result class", () => {
  expect(restore({ _tag: "Handoff", flow: "run", payload: "value" })).toBeInstanceOf(Flow.Handoff)
})
it("handoff payloads are independent of the completion success schema", () => {
  const result = restore({ _tag: "Handoff", flow: "other", payload: { value: "text" } })
  expect(result._tag === "Handoff" && result.payload).toEqual({ value: "text" })
})
it("an empty handoff destination is rejected while loading", () => {
  expect(() => restore({ _tag: "Handoff", flow: "", payload: null })).toThrow()
})
it("a handoff requires an explicit payload even when the destination exists", () => {
  expect(() => restore({ _tag: "Handoff", flow: "next" })).toThrow()
})
it("a continuation cannot be decoded directly as a persisted settlement", () => {
  expect(() => restore(to("next", {}))).toThrow()
})
it("a stored suspended round acquires its runtime result marker", () => {
  const value = { _tag: "Suspended" }
  expect(Flow.isResult(value)).toBe(false)
  expect(Flow.isResult(restore(value))).toBe(true)
})
it("an invalid suspension cause is distinct from an omitted cause", () => {
  expect(() => restore({ _tag: "Suspended", cause: "pending" })).toThrow()
})
it("a completion cannot replace its exit with an author value", () => {
  expect(() => restore({ _tag: "Complete", value: 7 })).toThrow()
})
it("a persisted completion revalidates its success payload", () => {
  const encode = Schema.encodeSync(round)
  const value = encode(new Flow.Complete({ exit: Exit.succeed(7) }))
  expect(restore(value)).toBeInstanceOf(Flow.Complete)
  expect(() => restore({ _tag: "Complete", exit: { _tag: "Success", value: "7" } })).toThrow()
})
