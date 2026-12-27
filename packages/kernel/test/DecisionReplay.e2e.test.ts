import { expect, it } from "@effect/vitest"
import { CapabilityPattern } from "@smthrs/capability/Capability"
import { PermissionRequired } from "@smthrs/capability/Permission"
import { Journal } from "@smthrs/journal/Journal"
import type { RunId } from "@smthrs/journal/JournalEvent"
import * as TestJournal from "@smthrs/journal/test/TestJournal"
import { Effect, Fiber, FileSystem, type Scope } from "effect"
import { decode } from "../src/GrantEvent.ts"
import { GrantStore, type Service } from "../src/GrantStore.ts"
import * as HostServices from "../src/HostServices.ts"
import * as Durable from "../src/JournalGrantStore.ts"
import * as Host from "../src/test/TestHost.ts"
import * as Workspace from "../src/Workspace.ts"
import { a, ask, b, envelope, pa, pb } from "./DecisionFixtures.ts"

const options = { runId: "job", policyRunId: "policy", planDigest: "plan", sourceId: "kernel" }
const guarded = <E>(s: Service, body: (fs: FileSystem.FileSystem) => Effect.Effect<void, E>) =>
  Effect.flatMap(FileSystem.FileSystem, body).pipe(
    Effect.provide(HostServices.layer),
    Effect.provideService(GrantStore, s),
    Effect.provide(Host.layer({ files: { "/work/a.txt": "alpha", "/work/b.txt": "beta" } }))
  )
const records = (name: string) =>
  Effect.gen(function*() {
    const journal = yield* Journal
    const page = yield* journal.entries({ runId: name as RunId, limit: 20 })
    expect(page.hasMore).toBe(false)
    return page.entries.map((entry) => {
      const result = decode(entry.payload)
      if (result._tag === "Failure") throw new Error("expected a recorded decision")
      expect(entry.sourceId).toBe(options.sourceId)
      expect(entry.eventType).toBe(result.success.eventType)
      return result.success
    })
  })
const check = <E>(name: string, body: () => Effect.Effect<void, E, Scope.Scope | Workspace.Workspace | Journal>) =>
  it.effect(
    name,
    () => body().pipe(Effect.provide(TestJournal.layer()), Effect.provide(Workspace.layer("/work")), Effect.scoped)
  )
check("a single session splits durable decisions across operational and policy journals", () =>
  Effect.gen(function*() {
    const s = yield* Durable.make(options)
    for (const [capability, resolution] of [[a, "once"], [b, "deny"], [a, "run"], [b, "remembered"]] as const) {
      const q = yield* ask(s, capability)
      yield* s.reply(q.id, resolution)
      if (resolution === "deny") yield* Effect.flip(Fiber.join(q.fiber))
      else yield* Fiber.join(q.fiber)
    }
    expect((yield* records("job")).map((x) => x.eventType)).toEqual([
      "flows.kernel.grant.once.v1",
      "flows.kernel.grant.denied.v1",
      "flows.kernel.grant.run.v1"
    ])
    expect(yield* records("policy")).toMatchObject([{
      runId: "job",
      requestId: "permission-4",
      scope: "remembered",
      pattern: pb
    }])
  }))

check(
  "a resumed plan reads both scopes and a subsequent plan sees only remembered decisions",
  () =>
    Effect.gen(function*() {
      const s = yield* Durable.make(options)
      yield* s.grantEnvelope(envelope)
      yield* s.grantEnvelope({ ...envelope, patterns: [pb], scope: "remembered" })
      const resumed = yield* Durable.make({ ...options, attended: false })
      yield* resumed.check(a)
      yield* resumed.check(b)
      const next = yield* Durable.make({ ...options, attended: false, planDigest: "next" })
      yield* next.check(b)
      expect(yield* Effect.flip(next.check(a))).toBeInstanceOf(PermissionRequired)
      expect(yield* records("job")).toHaveLength(1)
      expect(yield* records("policy")).toHaveLength(1)
    })
)

check("switching back to a previously active plan restores its original envelope", () =>
  Effect.gen(function*() {
    const first = yield* Durable.make({ ...options, envelope: { patterns: [pa] } })
    yield* first.check(a)
    const next = yield* Durable.make({ ...options, planDigest: "next", envelope: { patterns: [pb] } })
    yield* next.check(b)
    const resumed = yield* Durable.make({ ...options, attended: false, envelope: { patterns: [pa] } })
    yield* resumed.check(a)
    expect(yield* Effect.flip(resumed.check(b))).toBeInstanceOf(PermissionRequired)
    expect((yield* records("job")).map((x) => x.planDigest)).toEqual(["plan", "next"])
  }))

check("a second run reuses remembered grants without repeating the original run record", () =>
  Effect.gen(function*() {
    const first = yield* Durable.make(options)
    const q = yield* ask(first)
    yield* first.reply(q.id, "remembered")
    yield* Fiber.join(q.fiber)
    const second = yield* Durable.make({ ...options, runId: "second", planDigest: "v2", attended: false })
    yield* second.check(a)
    expect(yield* records("second")).toEqual([])
    expect(yield* records("policy")).toMatchObject([{ scope: "remembered", runId: "job", planDigest: "plan" }])
  }))

check(
  "identical construction envelopes in different scopes retain independent durable identity",
  () =>
    Effect.gen(function*() {
      const run = { ...options, envelope: { patterns: [pa] } }
      const policy = { ...options, envelope: { patterns: [pa], scope: "remembered" as const } }
      yield* Durable.make(run)
      yield* Durable.make(policy)
      yield* Durable.make(run)
      yield* Durable.make(policy)
      expect(yield* records("job")).toMatchObject([{ scope: "run", patterns: [pa] }])
      expect(yield* records("policy")).toMatchObject([{ scope: "remembered", patterns: [pa] }])
    })
)

check("a runtime envelope becomes the next constructor's canonical replay record", () =>
  Effect.gen(function*() {
    const first = yield* Durable.make(options)
    yield* first.grantEnvelope({ ...envelope, patterns: [pb, pa, pb] })
    const next = yield* Durable.make({ ...options, attended: false, envelope: { patterns: [pa, pb] } })
    yield* next.check(a)
    yield* next.check(b)
    expect(yield* records("job")).toMatchObject([{ patterns: [pa, pb] }])
  }))

check("a replayed envelope serves both names through the aggregate host filesystem", () =>
  Effect.gen(function*() {
    yield* Durable.make({ ...options, envelope: { patterns: [pa, pb] } })
    const s = yield* Durable.make({ ...options, attended: false })
    yield* guarded(s, (fs) =>
      Effect.gen(function*() {
        expect(yield* fs.readFileString("/work/a.txt")).toBe("alpha")
        expect(yield* fs.readFileString("/work/b.txt")).toBe("beta")
        expect(yield* fs.exists("/work/a.txt")).toBe(true)
      }))
    expect(yield* records("job")).toHaveLength(1)
  }))

check("a remembered file selection supports an offline rewrite in a separate run", () =>
  Effect.gen(function*() {
    const write = new CapabilityPattern({ action: "fs:write", resource: a.resource })
    yield* Durable.make({ ...options, envelope: { patterns: [pa, write], scope: "remembered" } })
    const s = yield* Durable.make({ ...options, attended: false, runId: "follow-up", planDigest: "v2" })
    yield* guarded(s, (fs) =>
      Effect.gen(function*() {
        yield* fs.writeFile("/work/a.txt", new TextEncoder().encode("revised"))
        expect(yield* fs.readFileString("/work/a.txt")).toBe("revised")
      }))
    expect(yield* records("follow-up")).toEqual([])
    expect(yield* records("policy")).toHaveLength(1)
  }))
