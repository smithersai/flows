import { describe, expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import type * as Client from "../src/SyncClient.ts"
import { SyncError } from "../src/SyncError.ts"
import * as Wire from "../src/SyncProtocol.ts"
import { makeNoop } from "../src/SyncServer.ts"
import { a, b, connect, cursor, entry, frame, single, workspace } from "./replayFixtures.ts"

const page = (
  entries: Wire.ReadResponse["entries"],
  done = true,
  cursors: Wire.WorkspaceCursor = []
): Wire.ReadResponse => ({ entries, done, cursors })
const script = (pages: Wire.ReadResponse[], frames: Wire.Frame[][] = [], limit?: number) =>
  Effect.gen(function*() {
    const reads: Wire.ReadRequest[] = []
    const follows: Wire.SubscribeRequest[] = []
    const client = yield* connect(
      makeNoop({
        // Count RPC effects when executed. Creating a read Effect does no I/O.
        read: (request) =>
          Effect.sync(() => {
            reads.push(request)
            return pages[reads.length - 1] ?? page([])
          }),
        subscribe: (request) => {
          follows.push(request)
          return Stream.fromIterable(frames[follows.length - 1] ?? [{ _tag: "Closed" as const }])
        }
      }),
      limit
    )
    return { client, reads, follows }
  })
const options = { scope: workspace, cursors: [] }
const take = (client: Client.Service, count: number, request: Client.SubscribeOptions = options) =>
  Stream.runCollect(Stream.take(client.subscribe(request), count))
const failure = (client: Client.Service, request: Client.SubscribeOptions = options) =>
  Effect.flip(Stream.runCollect(client.subscribe(request)))

describe("Durable page handoff", () => {
  it.effect("does not eagerly start a bootstrap or install caller positions", () =>
    Effect.gen(function*() {
      const { client, reads } = yield* script([])
      client.subscribe({ scope: single, cursors: [cursor(2)] })
      expect(reads).toEqual([])
      expect(yield* client.cursors).toEqual([])
    }))
  it.effect("advances the read cursor and preserves scope and page size across a durable handoff", () =>
    Effect.gen(function*() {
      const { client, reads } = yield* script([page([entry(1)], false), page([entry(6)])])
      yield* take(client, 2, { scope: single, cursors: [] })
      expect(reads.map(({ cursors }) => cursors)).toEqual([[], [cursor(1)]])
      expect(reads.map(({ scope, limit }) => ({ scope, limit }))).toEqual([{ scope: single, limit: 256 }, {
        scope: single,
        limit: 256
      }])
    }))
  it.effect("ignores speculative response cursors when switching from an empty bootstrap to live", () =>
    Effect.gen(function*() {
      const { client, follows } = yield* script([page([], true, [cursor(99), cursor(4, b)])], [[frame(0, 2, [2])]])
      expect(yield* take(client, 1)).toEqual([entry(2)])
      expect(follows[0]?.cursors).toEqual([])
      expect(yield* client.cursors).toEqual([cursor(2)])
    }))
  it.effect("merges supplied inactive positions with fresh rows for follow without acknowledging inactive runs", () =>
    Effect.gen(function*() {
      const { client, follows } = yield* script([page([entry(2)])])
      yield* failure(client, { scope: workspace, cursors: [cursor(4, b)] })
      expect(follows[0]?.cursors).toEqual([cursor(2), cursor(4, b)])
      expect(yield* client.cursors).toEqual([cursor(2)])
    }))
  it.effect("does not prefetch a later page after the consumer stops inside an incomplete one", () =>
    Effect.gen(function*() {
      const { client, reads, follows } = yield* script([page([entry(1), entry(2)], false)])
      yield* take(client, 1)
      expect(reads).toHaveLength(1)
      expect(follows).toEqual([])
    }))
  it.effect("keeps committed rows when a later durable page makes no progress", () =>
    Effect.gen(function*() {
      const { client, follows } = yield* script([page([entry(2)], false), page([], false)])
      expect(yield* failure(client)).toMatchObject({ code: "protocol_violation" })
      expect(yield* client.cursors).toEqual([cursor(2)])
      expect(follows).toEqual([])
    }))
  it.effect("does not partially admit a second page beyond the aggregate byte limit", () =>
    Effect.gen(function*() {
      const { client } = yield* script(
        [page([entry(1)], false), page([entry(2), entry(3)])],
        [],
        Wire.encodedByteLength(entry(1))
      )
      expect(yield* failure(client)).toMatchObject({ code: "frame_too_large" })
      expect(yield* client.cursors).toEqual([cursor(1)])
    }))
  it.effect("starts live with earlier acknowledged positions when a later bootstrap is empty", () =>
    Effect.gen(function*() {
      const { client, follows } = yield* script([page([entry(4)]), page([])], [[frame(5, 8, [8])]])
      yield* take(client, 1)
      expect(yield* take(client, 1)).toEqual([entry(8)])
      expect(follows[0]?.cursors).toEqual([cursor(4)])
    }))
  it.effect("keeps previously returned cursor snapshots immutable across subscriptions", () =>
    Effect.gen(function*() {
      const { client } = yield* script([page([entry(1)]), page([entry(2)])])
      yield* take(client, 1)
      const saved = yield* client.cursors
      yield* take(client, 1)
      expect(saved).toEqual([cursor(1)])
      expect(yield* client.cursors).toEqual([cursor(2)])
    }))
  it.effect("isolates acknowledgement state between clients sharing one transport", () =>
    Effect.gen(function*() {
      const server = makeNoop({ read: () => Effect.succeed(page([entry(4)])) })
      const left = yield* connect(server)
      const right = yield* connect(server)
      yield* take(left, 1)
      expect(yield* right.cursors).toEqual([])
    }))
})

describe("Live page handoff", () => {
  it.effect("requests exactly one frame of credit after each exhausted page", () =>
    Effect.gen(function*() {
      const { client, follows } = yield* script([], [[frame(0, 1, [1])], [frame(2, 3, [3])]])
      yield* take(client, 2, { scope: single, cursors: [] })
      expect(follows).toEqual([{ scope: single, cursors: [], credit: 1 }, {
        scope: single,
        cursors: [cursor(1)],
        credit: 1
      }])
    }))
  it.effect("handles an empty finite response without advancing the next request", () =>
    Effect.gen(function*() {
      const { client, follows } = yield* script([], [[], [frame(2, 3, [3])]])
      yield* take(client, 1, { scope: single, cursors: [cursor(1)] })
      expect(follows[1]).toEqual(follows[0])
    }))
  it.effect("does not advance on empty covered intervals", () =>
    Effect.gen(function*() {
      const { client, follows } = yield* script([], [[frame(0, 5, [])], [frame(0, 6, [6])]])
      expect(yield* take(client, 1)).toEqual([entry(6)])
      expect(follows[1]?.cursors).toEqual([])
    }))
  it.effect("acknowledges only consumed entries inside a multi-entry live frame", () =>
    Effect.gen(function*() {
      const { client } = yield* script([], [[frame(0, 7, [1, 4, 7])]])
      expect(yield* take(client, 2)).toEqual([entry(1), entry(4)])
      expect(yield* client.cursors).toEqual([cursor(4)])
    }))
  it.effect("acknowledges the last observed sequence when coverage extends past it", () =>
    Effect.gen(function*() {
      const { client, follows } = yield* script([], [[frame(0, 10, [3])], [frame(4, 11, [11])]])
      yield* take(client, 2)
      expect(follows[1]?.cursors).toEqual([cursor(3)])
    }))
  it.effect("filters overlapping live history against the just-consumed durable tail", () =>
    Effect.gen(function*() {
      const { client } = yield* script([page([entry(1), entry(4)])], [[frame(0, 8, [1, 4, 8])]])
      expect(yield* take(client, 3)).toEqual([entry(1), entry(4), entry(8)])
    }))
  it.effect("tracks a gap independently of higher sequence numbers from another run", () =>
    Effect.gen(function*() {
      const { client } = yield* script([page([entry(50), entry(2, b)])], [[frame(4, 5, [5], b)]])
      expect(yield* failure(client)).toMatchObject({ runId: b, expectedFrom: 3, receivedFrom: 4 })
      expect(yield* client.cursors).toEqual([cursor(50), cursor(2, b)])
    }))
  it.effect("retains preceding live progress while rejecting an internally unordered next frame", () =>
    Effect.gen(function*() {
      const { client } = yield* script([], [[frame(0, 1, [1])], [frame(2, 4, [2, 4, 3])]])
      expect(yield* failure(client)).toMatchObject({ code: "protocol_violation" })
      expect(yield* client.cursors).toEqual([cursor(1)])
    }))
  it.effect("propagates live backpressure without a transport reconnect", () =>
    Effect.gen(function*() {
      let attempts = 0
      const refusal = new SyncError({ code: "backpressure", message: "try later" })
      const client = yield* connect(makeNoop({
        subscribe: () => {
          attempts++
          return Stream.fail(refusal)
        }
      }))
      expect(yield* failure(client)).toBe(refusal)
      expect(attempts).toBe(1)
    }))
  it.effect("retains each run's latest position after a terminal close", () =>
    Effect.gen(function*() {
      const { client } = yield* script([page([entry(3, b)])], [[frame(0, 9, [9], a)], [frame(4, 6, [6], b)], [{
        _tag: "Closed",
        reason: "finished"
      }]])
      expect(yield* failure(client)).toMatchObject({ code: "closed" })
      expect(yield* client.cursors).toEqual([cursor(9), cursor(6, b)])
    }))
})
