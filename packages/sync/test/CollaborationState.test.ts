import { describe, expect, it } from "@effect/vitest"
import { Journal } from "@smthrs/journal"
import { Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import * as Commands from "../src/BranchCommands.ts"
import * as Presence from "../src/BranchPresence.ts"
import * as B from "../src/BranchProtocol.ts"
import { encodedByteLength } from "../src/SyncProtocol.ts"
import { alice, bob, branch, capability, durable, other, share } from "./replayFixtures.ts"

const roster = (branchId = branch) => ({ branchId, capability: capability(branchId) })
const join = (participantId = alice, branchId = branch) => ({
  ...roster(branchId),
  participantId,
  displayName: "Writer",
  cursor: null
})
const position = new B.Cursor({ cardId: "outline", offset: 12 })
const makePresence = Presence.makeMemory({ leaseMs: 100 }).pipe(Effect.provide(share))
const tick = (ms: number) => TestClock.adjust(Duration.millis(ms))

describe("Roster changes", () => {
  it.effect("distinguishes people with the same display name", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce(join(bob))
      yield* p.announce(join())
      expect((yield* p.list(roster())).map((person) => person.participantId)).toEqual([alice, bob])
    }))
  it.effect("replaces the display name without mutating an earlier list", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce(join())
      const before = yield* p.list(roster())
      yield* p.announce({ ...join(), displayName: "Reviewer" })
      expect(before).toMatchObject([{ displayName: "Writer" }])
      expect(yield* p.list(roster())).toMatchObject([{ displayName: "Reviewer" }])
    }))
  it.effect("allows an active participant to clear the shared cursor", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce({ ...join(), cursor: position })
      yield* p.announce(join())
      expect(yield* p.list(roster())).toMatchObject([{ cursor: null }])
    }))
  it.effect("accepts movement backward on a different card", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce({ ...join(), cursor: position })
      const cursor = new B.Cursor({ cardId: "intro", offset: 0 })
      yield* p.announce({ ...join(), cursor })
      expect(yield* p.list(roster())).toMatchObject([{ cursor }])
    }))
  it.effect("does not reuse a departed participant's cursor on rejoin", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce({ ...join(), cursor: position })
      yield* p.leave(join())
      yield* p.announce(join())
      expect(yield* p.list(roster())).toMatchObject([{ participantId: alice, cursor: null }])
    }))
  it.effect("keeps the same participant active on a second branch after leaving the first", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce(join())
      const there = yield* p.announce({ ...join(alice, other), cursor: position })
      yield* p.leave(join())
      expect(yield* p.list(roster(other))).toEqual([there])
    }))
  it.effect("does not remove other participants when leave is retried", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      const survivor = yield* p.announce(join(bob))
      yield* p.announce(join())
      yield* p.leave(join())
      yield* p.leave(join())
      expect(yield* p.list(roster())).toEqual([survivor])
    }))
  it.effect("reading frequently does not renew a lease", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce(join())
      yield* tick(99)
      expect(yield* p.list(roster())).toHaveLength(1)
      yield* tick(1)
      expect(yield* p.list(roster())).toEqual([])
    }))
  it.effect("renewal replaces remaining time rather than accumulating lease intervals", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      const before = yield* p.announce(join())
      yield* tick(10)
      const after = yield* p.announce(join())
      expect(after.leaseExpiresAtMs - before.leaseExpiresAtMs).toBe(10)
      yield* tick(100)
      expect(yield* p.list(roster())).toEqual([])
    }))
  it.effect("staggered participants expire independently on the same branch", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce(join())
      yield* tick(60)
      const second = yield* p.announce(join(bob))
      yield* tick(40)
      expect(yield* p.list(roster())).toEqual([second])
    }))
  it.effect("replaces an expired record even if no list swept it", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      yield* p.announce({ ...join(), cursor: position })
      yield* tick(150)
      const next = yield* p.announce({ ...join(), displayName: "Returned" })
      expect(yield* p.list(roster())).toEqual([next])
      expect(next.cursor).toBeNull()
    }))
  it.effect("keeps roster state local to a service instance", () =>
    Effect.gen(function*() {
      const p = yield* makePresence
      const q = yield* makePresence
      yield* p.announce(join())
      expect(yield* q.list(roster())).toEqual([])
    }))
})

const send = (id: string, branchId = branch, args = "copy", participantId = alice) => ({
  capability: capability(branchId),
  submission: Commands.submission({
    branchId,
    commandId: id as B.CommandId,
    participantId,
    name: "edit",
    target: "title",
    args
  })
})
const page = (branchId = branch) =>
  Effect.flatMap(Journal.Journal, (j) => j.entries({ runId: B.branchRunId(branchId), limit: 100 }))
describe("Command lifecycle", () => {
  it.effect("stores the full collaboration payload without transport wrapper metadata", () =>
    Effect.gen(function*() {
      const ledger = yield* Commands.makeLive
      const request = send("rename", branch, "Résumé", bob)
      yield* ledger.submit(request)
      const entries = (yield* page()).entries
      expect(entries[0]?.payload).toEqual({ ...request.submission })
      expect(entries[0]?.meta).toBeNull()
    }).pipe(Effect.provide(durable)))
  it.effect("admits independent edits with identical text and distinct ids", () =>
    Effect.gen(function*() {
      const ledger = yield* Commands.makeLive
      const first = yield* ledger.submit(send("one"))
      const second = yield* ledger.submit(send("two"))
      expect(second.status).toBe("admitted")
      expect(second.seq).toBeGreaterThan(first.seq)
      expect((yield* page()).entries).toHaveLength(2)
    }).pipe(Effect.provide(durable)))
  it.effect("scopes command ids independently across branch journals", () =>
    Effect.gen(function*() {
      const ledger = yield* Commands.makeLive
      yield* ledger.submit(send("rename"))
      const second = yield* ledger.submit(send("rename", other, "new"))
      expect(second).toMatchObject({ status: "admitted", branchId: other })
      expect((yield* page(other)).entries[0]?.payload).toMatchObject({ args: "new" })
      expect((yield* page()).entries[0]?.payload).toMatchObject({ args: "copy" })
    }).pipe(Effect.provide(durable)))
  it.effect("retains original text and author when another participant retries the same command", () =>
    Effect.gen(function*() {
      const ledger = yield* Commands.makeLive
      const receipt = yield* ledger.submit(send("one"))
      const retry = yield* ledger.submit(send("one", branch, "rewrite", bob))
      expect(retry).toMatchObject({ status: "duplicate", seq: receipt.seq })
      expect((yield* page()).entries).toMatchObject([{ payload: { participantId: alice, args: "copy" } }])
    }).pipe(Effect.provide(durable)))
  it.effect("returns the original sequence even after newer edits are admitted", () =>
    Effect.gen(function*() {
      const ledger = yield* Commands.makeLive
      const first = yield* ledger.submit(send("one"))
      yield* ledger.submit(send("two"))
      const third = yield* ledger.submit(send("three"))
      const retry = yield* ledger.submit(send("one"))
      expect(retry.seq).toBe(first.seq)
      expect(retry.seq).toBeLessThan(third.seq)
      expect((yield* page()).entries).toHaveLength(3)
    }).pipe(Effect.provide(durable)))
  it.effect("admits an edit exactly at its encoded byte limit", () =>
    Effect.gen(function*() {
      const request = send("one", branch, "編集")
      const ledger = yield* Commands.makeLiveWith({ maxCommandBytes: encodedByteLength(request.submission) })
      expect((yield* ledger.submit(request)).status).toBe("admitted")
    }).pipe(Effect.provide(durable)))
  it.effect("allows a corrected smaller payload to reuse an unadmitted command id", () =>
    Effect.gen(function*() {
      const accepted = send("one")
      const ledger = yield* Commands.makeLiveWith({ maxCommandBytes: encodedByteLength(accepted.submission) })
      expect((yield* Effect.flip(ledger.submit(send("one", branch, "longer text")))).code).toBe("frame_too_large")
      expect((yield* ledger.submit(accepted)).status).toBe("admitted")
      expect((yield* page()).entries).toHaveLength(1)
    }).pipe(Effect.provide(durable)))
  it.effect("retries hydration after a transient journal failure", () =>
    Effect.gen(function*() {
      const journal = yield* Journal.Journal
      let attempts = 0
      const service = Layer.succeed(
        Journal.Journal,
        Journal.make({
          ...journal,
          entries: (options) =>
            ++attempts === 1
              ? Effect.fail(new Journal.JournalError({ code: "journal_closed", message: "offline" })) :
              journal.entries(options)
        })
      )
      const ledger = yield* Commands.makeLive.pipe(Effect.provide(service))
      expect((yield* Effect.flip(ledger.submit(send("retry")))).message).toBe("offline")
      expect((yield* ledger.submit(send("retry"))).status).toBe("admitted")
      expect(attempts).toBe(2)
    }).pipe(Effect.provide(durable)))
})
