import { expect, it } from "@effect/vitest"
import { GrantStoreError, PermissionDenied, PermissionRequired, Rule } from "@smthrs/capability/Permission"
import { Effect, Fiber } from "effect"
import { envelopeSignature } from "../src/GrantStore.ts"
import { a, allReads, ask, b, envelope, make, pa, pb, recording } from "./DecisionFixtures.ts"

const failed = () => new GrantStoreError({ code: "journal_failed", message: "write failed" })
it.effect("a pending request snapshots the top-level metadata at allocation", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make()
    const meta = { label: "initial" }
    const { id, fiber } = yield* ask(s, a, meta)
    meta.label = "changed"
    expect((yield* s.list)[0]?.meta).toEqual({ label: "initial" })
    yield* s.reply(id, "once")
    yield* Fiber.join(fiber)
  })))

it.effect("one caller's missing metadata does not inherit the previous request context", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make()
    const first = yield* ask(s, a, { origin: "worker" })
    const second = yield* ask(s, a)
    expect((yield* s.list).map((item) => item.meta)).toEqual([{ origin: "worker" }, {}])
    yield* s.reply(first.id, "run")
    yield* Fiber.join(second.fiber)
  })))

it.effect("list snapshots remain stable when a later response retires the request", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make()
    const q = yield* ask(s)
    const snapshot = yield* s.list
    yield* s.reply(q.id, "once")
    expect(yield* s.list).toEqual([])
    expect(snapshot).toEqual([q.entry])
  })))

it.effect("reusing the list effect observes arrivals and removals", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make()
    const list = s.list
    expect(yield* list).toEqual([])
    const q = yield* ask(s)
    expect(yield* list).toEqual([q.entry])
    yield* s.reply(q.id, "once")
    expect(yield* list).toEqual([])
  })))

it.effect("processing a middle decision leaves the other requests in allocation order", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make()
    const first = yield* ask(s)
    const middle = yield* ask(s, b)
    const last = yield* ask(s)
    yield* s.reply(middle.id, "once")
    expect(yield* s.list).toEqual([first.entry, last.entry])
    yield* s.reply(last.id, "run")
    yield* Fiber.join(first.fiber)
  })))

it.effect("replies record user decision order independently of request order", () =>
  Effect.scoped(Effect.gen(function*() {
    const { events, s } = yield* recording()
    const first = yield* ask(s)
    const second = yield* ask(s, b)
    yield* s.reply(second.id, "once")
    yield* s.reply(first.id, "run")
    expect(events).toMatchObject([{ requestId: second.id, scope: "once" }, { requestId: first.id, scope: "run" }])
  })))

it.effect("denying one duplicate leaves its peer independently answerable", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make()
    const x = yield* ask(s)
    const y = yield* ask(s)
    yield* s.reply(x.id, "deny")
    expect(yield* Effect.flip(Fiber.join(x.fiber))).toBeInstanceOf(PermissionDenied)
    expect(yield* s.list).toEqual([y.entry])
    yield* s.reply(y.id, "once")
    yield* Fiber.join(y.fiber)
  })))

it.effect("a denial is a recorded decision for this invocation and a later call can ask again", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const x = yield* ask(s)
    yield* s.reply(x.id, "deny")
    const y = yield* ask(s)
    yield* s.reply(y.id, "once")
    expect(events).toMatchObject([{ requestId: x.id, eventType: "flows.kernel.grant.denied.v1" }, {
      requestId: y.id,
      eventType: "flows.kernel.grant.once.v1"
    }])
  })))

it.effect("a once reply records the requested resource even if a broader selection was supplied", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const x = yield* ask(s)
    yield* s.reply(x.id, "once", allReads)
    expect(events).toMatchObject([{ pattern: pa, capability: a, scope: "once" }])
    const next = yield* ask(s)
    yield* s.reply(next.id, "once")
  })))

it.effect("a denial records the exact request with its displayed tier and plan", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const x = yield* ask(s)
    yield* s.reply(x.id, "deny", allReads)
    expect(events).toMatchObject([{
      pattern: pa,
      capability: a,
      scope: "once",
      tier: x.entry.tier,
      runId: "job",
      planDigest: "plan"
    }])
  })))

it.effect("remembered replies default to an exact pattern without requiring a plan", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording({ planDigest: undefined })
    const x = yield* ask(s)
    yield* s.reply(x.id, "remembered")
    yield* s.check(a)
    expect(events).toMatchObject([{ pattern: pa, scope: "remembered" }])
    expect(events[0]?.planDigest).toBeUndefined()
    const other = yield* ask(s, b)
    yield* s.reply(other.id, "once")
  })))

it.effect("an anonymous once decision carries the empty run id", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording({ runId: undefined, planDigest: undefined })
    const x = yield* ask(s)
    yield* s.reply(x.id, "once")
    expect(events).toMatchObject([{ requestId: x.id, runId: "", scope: "once" }])
    expect(events[0]?.planDigest).toBeUndefined()
  })))

it.effect("a delayed reply after resolution cannot append another event", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const x = yield* ask(s)
    yield* s.reply(x.id, "once")
    expect(yield* Effect.flip(s.reply(x.id, "remembered"))).toMatchObject({ code: "request_not_found" })
    expect(events).toHaveLength(1)
  })))

it.effect("a late reply for a request covered by another decision is stale", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const first = yield* ask(s)
    const second = yield* ask(s, b)
    yield* s.reply(first.id, "run", allReads)
    yield* Fiber.join(second.fiber)
    expect(yield* Effect.flip(s.reply(second.id, "deny"))).toMatchObject({ code: "request_not_found" })
    expect(events).toHaveLength(1)
  })))

it.effect("the same request number is local to each independently scoped store", () =>
  Effect.scoped(Effect.gen(function*() {
    const left = yield* make()
    const right = yield* make()
    const l = yield* ask(left)
    const r = yield* ask(right)
    expect(l.id).toBe(r.id)
    yield* left.reply(l.id, "once")
    expect(yield* right.list).toEqual([r.entry])
    yield* right.reply(r.id, "once")
  })))

it.effect("an interrupted waiter contributes no persisted decision", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const x = yield* ask(s)
    yield* Fiber.interrupt(x.fiber)
    expect(yield* Effect.flip(s.reply(x.id, "once"))).toMatchObject({ code: "request_not_found" })
    expect(events).toEqual([])
  })))

it.effect("request metadata stays out of durable event records", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const x = yield* ask(s, a, { description: "only for the dialog" })
    yield* s.reply(x.id, "run")
    expect(events[0]).not.toHaveProperty("meta")
    expect(events[0]).toMatchObject({ requestId: x.id, capability: a })
  })))

it.effect("persistent rules consume neither new request ids nor extra event slots", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const x = yield* ask(s)
    yield* s.reply(x.id, "run")
    yield* s.check(a)
    yield* s.check(a)
    const next = yield* ask(s, b)
    expect(next.id).toBe("permission-2")
    expect(events).toHaveLength(1)
    yield* s.reply(next.id, "once")
  })))

it.effect("unattended retries allocate fresh identities without creating pending rows", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording({ attended: false })
    const check = s.check(a)
    expect(yield* Effect.flip(check)).toMatchObject({ requestId: "permission-1" })
    expect(yield* Effect.flip(check)).toMatchObject({ requestId: "permission-2" })
    expect(yield* s.list).toEqual([])
    expect(events).toEqual([])
  })))

it.effect("parallel unattended requests allocate distinct ids and preserve per-check metadata", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make({ attended: false })
    const results = yield* Effect.forEach([1, 2, 3], (i) => Effect.flip(s.check(a, { index: i })), {
      concurrency: "unbounded"
    })
    const ids = results.map((result, i) => {
      if (!(result instanceof PermissionRequired)) throw new Error("expected unattended request")
      expect(result.meta).toEqual({ index: i + 1 })
      return result.requestId
    })
    expect(ids.sort()).toEqual(["permission-1", "permission-2", "permission-3"])
  })))

it.effect("a policy match does not consume an unattended request number", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make({ attended: false, rules: [new Rule({ effect: "allow", pattern: pa })] })
    yield* s.check(a)
    expect(yield* Effect.flip(s.check(b))).toMatchObject({ requestId: "permission-1" })
  })))

it.effect("a reported unattended request cannot be answered through the pending queue", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording({ attended: false })
    const result = yield* Effect.flip(s.check(a))
    if (!(result instanceof PermissionRequired)) throw new Error("expected request")
    expect(yield* Effect.flip(s.reply(result.requestId, "once"))).toMatchObject({ code: "request_not_found" })
    expect(events).toEqual([])
  })))

it.effect("a run envelope resolves an unattended retry without another request", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording({ attended: false })
    expect(yield* Effect.flip(s.check(a))).toBeInstanceOf(PermissionRequired)
    yield* s.grantEnvelope(envelope)
    yield* s.check(a)
    expect(events).toHaveLength(1)
    expect(yield* Effect.flip(s.check(b))).toMatchObject({ requestId: "permission-2" })
  })))

it.effect("adding a new predicate to an existing envelope records a distinct approval", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording({ envelope, attended: false })
    yield* s.grantEnvelope({ ...envelope, patterns: [pb, pa] })
    yield* s.check(b)
    expect(events).toMatchObject([{ patterns: [pa] }, { patterns: [pa, pb] }])
  })))

it.effect("identical predicate sets in different scopes retain distinct records", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    yield* s.grantEnvelope(envelope)
    yield* s.grantEnvelope({ ...envelope, scope: "remembered" })
    yield* s.grantEnvelope(envelope)
    expect(events.map((event) => event.scope)).toEqual(["run", "remembered"])
  })))

it.effect("parallel equivalent approvals append one canonical record", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    yield* Effect.forEach(
      [[pb, pa], [pa, pb], [pa, pa, pb]],
      (patterns) => s.grantEnvelope({ ...envelope, patterns }),
      { concurrency: 3 }
    )
    expect(events).toMatchObject([{ patterns: [pa, pb] }])
  })))

it.effect("independent simultaneous envelopes resolve their own waiters", () =>
  Effect.scoped(Effect.gen(function*() {
    const { s, events } = yield* recording()
    const first = yield* ask(s)
    const second = yield* ask(s, b)
    yield* Effect.all([s.grantEnvelope(envelope), s.grantEnvelope({ ...envelope, patterns: [pb] })], { concurrency: 2 })
    yield* Fiber.join(first.fiber)
    yield* Fiber.join(second.fiber)
    expect(yield* s.list).toEqual([])
    expect(events).toHaveLength(2)
  })))

it.effect("a failed remembered commit can be retried as a one-time decision", () =>
  Effect.scoped(Effect.gen(function*() {
    let fail = true
    const s = yield* make({ persist: () => fail ? Effect.fail(failed()) : Effect.void })
    const x = yield* ask(s)
    expect(yield* Effect.flip(s.reply(x.id, "remembered"))).toMatchObject({ code: "journal_failed" })
    fail = false
    yield* s.reply(x.id, "once")
    yield* Fiber.join(x.fiber)
    const next = yield* ask(s)
    yield* s.reply(next.id, "once")
  })))

it.effect("a failed run decision leaves a second request independently answerable", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make({ persist: (event) => event.scope === "run" ? Effect.fail(failed()) : Effect.void })
    const x = yield* ask(s)
    const y = yield* ask(s, b)
    yield* Effect.flip(s.reply(x.id, "run", allReads))
    yield* s.reply(y.id, "once")
    yield* Fiber.join(y.fiber)
    expect(yield* s.list).toEqual([x.entry])
    yield* s.reply(x.id, "once")
  })))

it.effect("an envelope write failure does not reserve the canonical identity", () =>
  Effect.scoped(Effect.gen(function*() {
    let calls = 0
    const s = yield* make({ persist: () => ++calls === 1 ? Effect.fail(failed()) : Effect.void })
    const x = yield* ask(s)
    expect(yield* Effect.flip(s.grantEnvelope(envelope))).toMatchObject({ code: "journal_failed" })
    expect(yield* s.list).toEqual([x.entry])
    yield* s.grantEnvelope({ ...envelope, patterns: [pa, pa] })
    yield* Fiber.join(x.fiber)
    yield* s.grantEnvelope(envelope)
    expect(calls).toBe(2)
  })))

it.effect("a construction envelope propagates persistence failure to the creator", () =>
  Effect.scoped(Effect.gen(function*() {
    expect(yield* Effect.flip(make({ envelope, persist: () => Effect.fail(failed()) }))).toMatchObject({
      code: "journal_failed"
    })
  })))

it.effect("a seeded construction signature skips persistence but activates the supplied patterns", () =>
  Effect.scoped(Effect.gen(function*() {
    const signature = envelopeSignature("plan", "run", [pa])
    const s = yield* make({
      attended: false,
      envelope,
      envelopeSignatures: [signature],
      persist: () => Effect.fail(failed())
    })
    yield* s.check(a)
    expect(yield* Effect.flip(s.check(b))).toBeInstanceOf(PermissionRequired)
  })))

it.effect("a seeded signature from another plan does not suppress the current decision", () =>
  Effect.scoped(Effect.gen(function*() {
    const { events } = yield* recording({ envelope, envelopeSignatures: [envelopeSignature("older", "run", [pa])] })
    expect(events).toMatchObject([{ planDigest: "plan", patterns: [pa] }])
  })))

it.effect("configured rules are snapshotted before their input list is reused", () =>
  Effect.scoped(Effect.gen(function*() {
    const rules = [new Rule({ effect: "allow", pattern: pa })]
    const s = yield* make({ attended: false, rules })
    rules.splice(0, 1, new Rule({ effect: "allow", pattern: pb }))
    yield* s.check(a)
    expect(yield* Effect.flip(s.check(b))).toBeInstanceOf(PermissionRequired)
  })))

it.effect("all replayed rule groups participate even when separated by an empty group", () =>
  Effect.scoped(Effect.gen(function*() {
    const s = yield* make({
      attended: false,
      rules: [[], [new Rule({ effect: "allow", pattern: pa })], [], [new Rule({ effect: "allow", pattern: pb })]]
    })
    yield* s.check(a)
    yield* s.check(b)
    expect(yield* s.list).toEqual([])
  })))
