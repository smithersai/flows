import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema, Stream } from "effect"
import * as Commands from "../src/BranchCommands.ts"
import * as Presence from "../src/BranchPresence.ts"
import * as P from "../src/BranchProjection.ts"
import * as B from "../src/BranchProtocol.ts"
import type * as Client from "../src/SyncClient.ts"
import * as Wire from "../src/SyncProtocol.ts"
import * as Server from "../src/SyncServer.ts"
import {
  a,
  alice,
  b,
  bob,
  branch,
  capability,
  connect,
  cursor,
  durable,
  entry,
  other,
  serverFor,
  single,
  workspace
} from "./replayFixtures.ts"

const submit = (
  ledger: Commands.Service,
  id: string,
  text: string,
  target = "",
  branchId = branch,
  participantId = alice
) =>
  ledger.submit({
    capability: capability(branchId),
    submission: Commands.submission({
      branchId,
      participantId,
      commandId: id as B.CommandId,
      name: target ? "edit" : B.SayCommand,
      args: text,
      target
    })
  })
const document = (branchId = branch) => ({
  scope: { _tag: "Run" as const, runId: B.branchRunId(branchId) },
  capability: capability(branchId),
  cursors: []
})
const take = (client: Client.Service, count: number, request: Client.SubscribeOptions) =>
  Stream.runCollect(Stream.take(client.subscribe(request), count))

describe("In-memory branch journeys", () => {
  it.effect("continues a saved draft after replacing both the writer service and reader client", () =>
    Effect.gen(function*() {
      const writer = yield* Commands.makeLive
      const server = yield* Server.makeLive
      const client = yield* connect(server)
      yield* submit(writer, "first", "draft", "title")
      yield* submit(writer, "second", "review")
      const initial = P.project(branch, yield* take(client, 2, document()))
      const restored = Schema.decodeUnknownSync(Schema.fromJsonString(P.State))(JSON.stringify(initial))
      const cursors = Schema.decodeUnknownSync(Schema.fromJsonString(Wire.WorkspaceCursor))(
        JSON.stringify(yield* client.cursors)
      )
      const next = yield* Commands.makeLive
      expect((yield* submit(next, "second", "review")).status).toBe("duplicate")
      yield* submit(next, "last", "approved", "title", branch, bob)
      const fresh = yield* connect(server)
      const delta = yield* take(fresh, 1, { ...document(), cursors })
      const result = delta.reduce(P.apply, restored)
      expect(result.fields).toMatchObject([{ value: "approved", participantId: bob }])
      expect(result.messages).toHaveLength(1)
      expect(result.commands.map((c) => c.commandId)).toEqual(["first", "second", "last"])
    }).pipe(Effect.provide(durable)))
  it.effect("switches documents in one client without confusing equal command ids", () =>
    Effect.gen(function*() {
      const ledger = yield* Commands.makeLive
      const client = yield* connect(yield* Server.makeLive)
      yield* submit(ledger, "start", "first")
      yield* submit(ledger, "start", "second", "", other)
      expect(P.project(branch, yield* take(client, 1, document())).messages[0]?.text).toBe("first")
      expect(P.project(other, yield* take(client, 1, document(other))).messages[0]?.text).toBe("second")
      yield* submit(ledger, "end", "final")
      expect(P.project(branch, yield* take(client, 1, document())).messages[0]?.text).toBe("final")
      expect(yield* client.cursors).toHaveLength(2)
    }).pipe(Effect.provide(durable)))
  it.effect("replays a departed editor's changes without restoring transient presence", () =>
    Effect.gen(function*() {
      const presence = yield* Presence.makeMemory({ leaseMs: 100 })
      const ledger = yield* Commands.makeLive
      const user = { branchId: branch, participantId: alice, capability: capability() }
      yield* presence.announce({ ...user, displayName: "Alice", cursor: null })
      yield* submit(ledger, "rename", "shared", "title")
      yield* presence.leave(user)
      const server = yield* Server.makeLive
      const history = yield* server.read({ ...document(), limit: 10 })
      expect(history.entries).toHaveLength(1)
      expect(P.project(branch, history.entries).fields).toMatchObject([{ participantId: alice, value: "shared" }])
      expect(yield* presence.list(user)).toEqual([])
    }).pipe(Effect.provide(durable)))
  it.effect("projects edits and chat identically from one-row pages and a full read", () =>
    Effect.gen(function*() {
      const ledger = yield* Commands.makeLive
      const server = yield* Server.makeLive
      yield* submit(ledger, "open", "initial", "title")
      yield* submit(ledger, "note", "discussion")
      yield* submit(ledger, "clear", "", "title", branch, bob)
      const full = yield* server.read({ ...document(), limit: 10 })
      let state = P.empty(branch)
      let cursors: Wire.WorkspaceCursor = []
      for (let i = 0; i < 3; i++) {
        const part = yield* server.read({ ...document(), limit: 1, cursors })
        state = part.entries.reduce(P.apply, state)
        cursors = part.cursors
      }
      expect(state).toEqual(P.project(branch, full.entries))
      expect(cursors).toEqual(full.cursors)
      expect(state.fields[0]?.value).toBe("")
    }).pipe(Effect.provide(durable)))
})

describe("Offline workspace replay", () => {
  it.effect("resumes a partially consumed multi-run page on a new client", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(3, b), entry(6, b), entry(1), entry(8)])
      const first = yield* connect(server)
      const prefix = yield* take(first, 3, { scope: workspace, cursors: [] })
      const otherClient = yield* connect(server)
      const tail = yield* take(otherClient, 1, { scope: workspace, cursors: yield* first.cursors })
      expect([...prefix, ...tail]).toEqual([entry(1), entry(8), entry(3, b), entry(6, b)])
    }))
  it.effect("discovers late durable work in a previously empty run when the workspace is reopened", () =>
    Effect.gen(function*() {
      const rows = [entry(1, b)]
      const server = yield* serverFor(rows, { ids: [b, a] })
      const client = yield* connect(server)
      const options = { scope: workspace, cursors: [] }
      expect(yield* take(client, 1, options)).toEqual([entry(1, b)])
      rows.push(entry(3, a), entry(7, b))
      expect(yield* take(client, 2, options)).toEqual([entry(3, a), entry(7, b)])
      expect(yield* client.cursors).toEqual([cursor(3, a), cursor(7, b)])
    }))
  it.effect("follows sparse live entries after exhausting a durable snapshot", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(2)], {
        overrides: {
          stream: ({ afterSequence }) =>
            Stream.fromIterable([entry(2), entry(12), entry(16)].filter((e) => e.seq > (afterSequence ?? -1)))
        }
      })
      const client = yield* connect(server)
      expect(yield* take(client, 3, { scope: single, cursors: [] })).toEqual([entry(2), entry(12), entry(16)])
      expect(yield* client.cursors).toEqual([cursor(16)])
    }))
  it.effect("round-trips durable pages and live frames through the JSON codecs before consumption", () =>
    Effect.gen(function*() {
      const rows = [entry(1, a, { title: "draft λ" }), entry(4, a, { title: "ready 🌍" })]
      const server = yield* serverFor(rows.slice(0, 1), { overrides: { stream: () => Stream.succeed(rows[1]!) } })
      const read = Schema.decodeUnknownSync(Schema.fromJsonString(Wire.ReadResponse))
      const frame = Schema.decodeUnknownSync(Schema.fromJsonString(Wire.Frame))
      const client = yield* connect({
        read: (r) => Effect.map(server.read(r), (result) => read(JSON.stringify(result))),
        subscribe: (r) => Stream.map(server.subscribe(r), (result) => frame(JSON.stringify(result)))
      })
      expect(yield* take(client, 2, { scope: single, cursors: [] })).toEqual(rows)
      expect(yield* client.cursors).toEqual([cursor(4)])
    }))
})
