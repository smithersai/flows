import { Journal, JournalEvent } from "@smthrs/journal"
import * as TestJournal from "@smthrs/journal/test/TestJournal"
import { Effect, Layer, Stream } from "effect"
import * as B from "../src/BranchProtocol.ts"
import * as BranchShare from "../src/BranchShare.ts"
import * as RunCatalog from "../src/RunCatalog.ts"
import * as SyncClient from "../src/SyncClient.ts"
import * as SyncPrincipal from "../src/SyncPrincipal.ts"
import type * as Wire from "../src/SyncProtocol.ts"
import * as SyncServer from "../src/SyncServer.ts"

export const runId = (value: string) => value as JournalEvent.RunId
export const seq = (n: number) => n as JournalEvent.Seq
export const a = runId("a")
export const b = runId("b")
export const workspace = { _tag: "Workspace" } as const
export const single = { _tag: "Run", runId: a } as const
export const cursor = (after: number, id = a) => ({ runId: id, afterSeq: seq(after) })
export const entry = (n: number, id = a, payload: unknown = n) =>
  new JournalEvent.Entry({
    runId: id,
    seq: seq(n),
    sourceSeq: n as JournalEvent.SourceSeq,
    sourceId: "test" as JournalEvent.SourceId,
    emittedAtMs: n,
    eventId: id + "-" + n,
    eventType: B.CommandEvent,
    payload,
    meta: null
  })
export const frame = (from: number, to: number, values: number[], id = a): Wire.EntriesFrame => ({
  _tag: "Entries",
  runId: id,
  fromSeq: seq(from),
  toSeq: seq(to),
  entries: values.map((n) => entry(n, id))
})

export const branch = "report" as B.BranchId
export const other = "notes" as B.BranchId
export const alice = "alice" as B.ParticipantId
export const bob = "bob" as B.ParticipantId
export const change = (n: number, overrides: Record<string, unknown> = {}) =>
  entry(n, B.branchRunId(branch), {
    commandId: "c" + n,
    name: B.SayCommand,
    participantId: alice,
    args: "text" + n,
    target: "",
    ...overrides
  })

// Local service fixture. No signing, transport or external configuration.
export const capability = (branchId = branch) =>
  new B.ShareCapability({
    signature: "",
    claims: new B.ShareClaims({
      branchId,
      capabilityId: "fixture",
      issuedAtMs: 0,
      expiresAtMs: 600000,
      access: "write"
    })
  })
export const share = Layer.succeed(
  BranchShare.BranchShare,
  BranchShare.makeNoop({ verify: (value) => Effect.succeed(value.claims) })
)
export const durable = Layer.mergeAll(share, TestJournal.layer(), RunCatalog.layerNoop)

export const connect = (server: SyncServer.Service, maxFrameBytes?: number) =>
  SyncClient.make({
    client: { "Sync.Read": server.read, "Sync.Subscribe": server.subscribe } as unknown as Parameters<
      typeof SyncClient.make
    >[0]["client"],
    ...(maxFrameBytes === undefined ? {} : { maxFrameBytes })
  })

export const serverFor = (rows: ReadonlyArray<JournalEvent.Entry>, options: {
  ids?: ReadonlyArray<JournalEvent.RunId>
  overrides?: Partial<Journal.Service>
  maxFrameBytes?: number
} = {}) => {
  const journal = Journal.layerNoop({
    entries: ({ runId, after, limit }) => {
      const visible = rows.filter((r) => r.runId === runId && r.seq > (after ?? -1))
      return Effect.succeed({ entries: visible.slice(0, limit), hasMore: visible.length > limit })
    },
    stream: ({ runId, afterSequence }) =>
      Stream.fromIterable(rows.filter((r) => r.runId === runId && r.seq > (afterSequence ?? -1))),
    ...options.overrides
  })
  const principal = SyncPrincipal.workspace("replay")
  return SyncServer.makeLiveWith({ maxFrameBytes: options.maxFrameBytes }).pipe(
    Effect.provide(Layer.mergeAll(journal, RunCatalog.layerStatic(options.ids ?? rows.map((r) => r.runId)))),
    Effect.map((service) =>
      SyncServer.make({
        read: (r) => Effect.provideService(service.read(r), SyncPrincipal.SyncPrincipal, principal),
        subscribe: (r) => Stream.provideService(service.subscribe(r), SyncPrincipal.SyncPrincipal, principal)
      })
    )
  )
}
