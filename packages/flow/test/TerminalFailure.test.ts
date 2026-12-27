import { Action, Flow, RetryPolicy, Sleep, WaitFor } from "@smthrs/flow"
import { Schema } from "effect"
import { expect, it } from "vitest"

const expired = new RetryPolicy.RetryPolicyExpired({
  actionName: "import",
  expirationMs: 1234,
  attempt: 2,
  lastError: { _tag: "Busy", queued: 0 }
})
const exhausted = new RetryPolicy.RetryAttemptsExhausted({
  actionName: "import",
  maxAttempts: 3,
  attempt: 3,
  lastError: null
})
const limit = new Flow.MaxRoundsExceeded({
  flowName: "loop",
  lineageId: "family-a",
  maxRounds: 4,
  roundOrdinal: 4,
  message: "no more rounds"
})
const timedOut = Schema.decodeUnknownSync(RetryPolicy.RetryPolicyExpired)
const outOfAttempts = Schema.decodeUnknownSync(RetryPolicy.RetryAttemptsExhausted)
const storage = (value: unknown): unknown => JSON.parse(JSON.stringify(value))
const encoded = Schema.encodeSync(RetryPolicy.RetryPolicyExpired)(expired)
const spent = Schema.encodeSync(RetryPolicy.RetryAttemptsExhausted)(exhausted)

it("a deadline failure uses its stable default code on the wire", () => {
  expect(encoded.code).toBe("retry_policy_expired")
  expect(encoded._tag).toBe("@smthrs/flow/RetryPolicyExpired")
})
it("the last transient failure keeps its nested zero in storage", () => {
  expect(timedOut(storage(encoded)).lastError).toEqual({ _tag: "Busy", queued: 0 })
})
it("a deadline must be present even when an attempt is known", () => {
  expect(() => timedOut({ ...encoded, expirationMs: undefined })).toThrow()
})
it("an exhaustion code cannot be paired with the timeout tag", () => {
  expect(() => timedOut({ ...encoded, code: spent.code })).toThrow()
})
it("a serialized attempt count must be a number", () => {
  expect(() => timedOut({ ...encoded, attempt: "2" })).toThrow()
})
it("an exhausted retry retains the configured limit independently of the elapsed time", () => {
  const failure = outOfAttempts(storage(spent))
  expect(failure.maxAttempts).toBe(3)
  expect(failure.code).toBe("retry_attempts_exhausted")
})
it("a null cause on the last attempt survives wire decoding", () => {
  expect(outOfAttempts(storage(spent)).lastError).toBeNull()
})
it("an attempts failure may omit the last error entirely", () => {
  const failure = new RetryPolicy.RetryAttemptsExhausted({ actionName: "write", maxAttempts: 1, attempt: 1 })
  expect(Schema.encodeSync(RetryPolicy.RetryAttemptsExhausted)(failure)).not.toHaveProperty("lastError")
})
it("a time bound alone cannot restore an attempts failure", () => {
  expect(() => outOfAttempts({ ...spent, maxAttempts: undefined, expirationMs: 100 })).toThrow()
})
it("a failed action carries its declared name rather than the failure tag", () => {
  expect(outOfAttempts(storage(spent)).actionName).toBe("import")
})
it("an execution identity error names the requested flow", () => {
  const failure = new Flow.ExecutionIdRequired({ flowName: "process/α" })
  expect(Schema.encodeSync(Flow.ExecutionIdRequired)(failure)).toMatchObject({
    code: "execution_id_required",
    flowName: "process/α"
  })
})
it("the round limit retains its lineage and refused zero-based ordinal", () => {
  const decoded = Schema.decodeUnknownSync(Flow.MaxRoundsExceeded)(Schema.encodeSync(Flow.MaxRoundsExceeded)(limit))
  expect(decoded.lineageId).toBe("family-a")
  expect(decoded.roundOrdinal).toBe(decoded.maxRounds)
  expect(decoded.code).toBe("max_rounds_exceeded")
})
it("a recorded round limit requires the lineage even when the flow has a name", () => {
  const wire = Schema.encodeSync(Flow.MaxRoundsExceeded)(limit)
  expect(() => Schema.decodeUnknownSync(Flow.MaxRoundsExceeded)({ ...wire, lineageId: undefined })).toThrow()
})
it("a missing timer deadline remains distinct from an ambiguous one", () => {
  const missing = new Sleep.SleepRequestInvalid({ code: "missing_deadline", message: "specify a time" })
  const both = new Sleep.SleepRequestInvalid({ code: "ambiguous_deadline", message: "choose one" })
  const encode = Schema.encodeSync(Sleep.SleepRequestInvalid)
  expect([encode(missing).code, encode(both).code]).toEqual(["missing_deadline", "ambiguous_deadline"])
})
it("timer validation rejects a code from the event vocabulary", () => {
  const value = { _tag: "@smthrs/flow/SleepRequestInvalid", code: "missing_target", message: "missing" }
  expect(() => Schema.decodeUnknownSync(Sleep.SleepRequestInvalid)(value)).toThrow()
})
it("the event error schema preserves a foreign execution diagnosis", () => {
  const failure = new WaitFor.WaitForRequestInvalid({
    code: "foreign_execution",
    message: "belongs to another execution"
  })
  expect(Schema.encodeSync(WaitFor.WaitForRequestInvalid)(failure).code).toBe("foreign_execution")
})
it("an unknown event failure code is rejected during load", () => {
  const value = { _tag: "@smthrs/flow/WaitForRequestInvalid", code: "invalid", message: "unknown" }
  expect(() => Schema.decodeUnknownSync(WaitFor.WaitForRequestInvalid)(value)).toThrow()
})
it("a structured reason survives an infrastructure interruption", () => {
  const reason = { host: "worker", retry: false }
  const wire = Schema.encodeSync(Action.InfraInterrupt)(new Action.InfraInterrupt({ reason }))
  expect(Schema.decodeUnknownSync(Action.InfraInterrupt)(storage(wire)).reason).toStrictEqual(reason)
})
it("a reasonless interruption omits the reason property", () => {
  const wire = Schema.encodeSync(Action.InfraInterrupt)(new Action.InfraInterrupt({}))
  expect(wire).not.toHaveProperty("reason")
  expect(wire.code).toBe("infra_interrupt")
})
it("a keyless dispatch conflict identifies the action in a replayable error", () => {
  const error = new Action.ConcurrentKeylessDispatch({ actionName: "index" })
  const wire = Schema.encodeSync(Action.ConcurrentKeylessDispatch)(error)
  expect(wire).toMatchObject({ code: "concurrent_keyless_dispatch", actionName: "index" })
})
it("a refused irreversible retry records the rejected attempt", () => {
  const error = new Action.IrreversibleRetryRequiresIdempotencyKey({ actionName: "post", attempt: 2 })
  expect(Schema.encodeSync(Action.IrreversibleRetryRequiresIdempotencyKey)(error)).toMatchObject({
    code: "irreversible_retry_requires_idempotency_key",
    attempt: 2
  })
})
it("a retry precondition failure cannot omit its attempt", () => {
  const value = new Action.IrreversibleRetryRequiresIdempotencyKey({ actionName: "publish", attempt: 2 })
  const wire = Schema.encodeSync(Action.IrreversibleRetryRequiresIdempotencyKey)(value)
  expect(() => Schema.decodeUnknownSync(Action.IrreversibleRetryRequiresIdempotencyKey)({ ...wire, attempt: null }))
    .toThrow()
})
it("an invalid declaration preserves the exact input path", () => {
  const failure = new Action.UncanonicalIdempotencyKey({
    actionName: "compile",
    reason: "unsupported",
    path: "$.items[3].value",
    message: "unsupported value"
  })
  const wire = Schema.encodeSync(Action.UncanonicalIdempotencyKey)(failure)
  expect(Schema.decodeUnknownSync(Action.UncanonicalIdempotencyKey)(storage(wire)).path).toBe("$.items[3].value")
})
it("the policy classifies the outer failure independently from its last error", () => {
  expect(RetryPolicy.errorTag(timedOut(storage(encoded)))).toBe("@smthrs/flow/RetryPolicyExpired")
})
it("a stored attempts failure cannot be interpreted as a timeout", () => {
  expect(() => timedOut(storage(spent))).toThrow()
})
