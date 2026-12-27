import { describe, expect, it } from "@effect/vitest"
import { Journal } from "@smthrs/journal"
import { Effect, Stream } from "effect"
import * as RunCatalog from "../src/RunCatalog.ts"
import { encodedByteLength } from "../src/SyncProtocol.ts"
import { a, b, cursor, entry, frame, serverFor, single, workspace } from "./replayFixtures.ts"

const request = { scope: workspace, cursors: [], limit: 10 }
const follow = { scope: single, cursors: [], credit: 10 }

describe("Workspace read windows", () => {
  it.effect("short circuits an empty catalog without consulting the journal", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([], { overrides: { entries: () => Effect.die("unexpected read") } })
      expect(yield* server.read(request)).toEqual({ done: true, entries: [], cursors: [] })
    }))
  it.effect("does not require catalog membership for a named run", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(6)], { ids: [] })
      expect(yield* server.read({ ...request, scope: single })).toEqual({
        done: true,
        entries: [entry(6)],
        cursors: [cursor(6)]
      })
    }))
  it.effect("keeps unrelated resume positions through a single run page", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(5), entry(8, b)])
      expect(yield* server.read({ ...request, scope: single, cursors: [cursor(2, b)] })).toEqual({
        done: true,
        entries: [entry(5)],
        cursors: [cursor(2, b), cursor(5)]
      })
    }))
  it.effect("lists the catalog again on each execution of a stored read", () =>
    Effect.gen(function*() {
      const { catalog, register } = yield* RunCatalog.makeMemory()
      const read = catalog.list
      const start = yield* read
      yield* register(b)
      const middle = yield* read
      yield* register(a)
      expect(start).toEqual([])
      expect(middle).toEqual([b])
      expect(yield* read).toEqual([b, a])
    }))
  it.effect("does not publish a run before its registration effect executes", () =>
    Effect.gen(function*() {
      const { catalog, register } = yield* RunCatalog.makeMemory()
      const pending = register(a)
      expect(yield* catalog.list).toEqual([])
      yield* pending
      expect(yield* catalog.list).toEqual([a])
    }))
  it.effect("passes only the unused page capacity to subsequent runs", () =>
    Effect.gen(function*() {
      const seen: Journal.EntriesOptions[] = []
      const server = yield* serverFor([], {
        ids: [b, a],
        overrides: {
          entries: (options) => {
            seen.push(options)
            return Effect.succeed({ entries: options.runId === a ? [entry(1), entry(3)] : [], hasMore: false })
          }
        }
      })
      yield* server.read({ ...request, cursors: [cursor(0, b)], limit: 3 })
      expect(seen).toEqual([{ runId: a, limit: 3 }, { runId: b, after: 0, limit: 1 }])
    }))
  it.effect("does not read later runs once the current window is full", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([], {
        ids: [a, b],
        overrides: {
          entries: ({ runId }) =>
            runId === a
              ? Effect.succeed({ entries: [entry(5)], hasMore: false }) :
              Effect.die("unexpected prefetch")
        }
      })
      const page = yield* server.read({ ...request, limit: 1 })
      expect(page).toEqual({ done: false, entries: [entry(5)], cursors: [cursor(5)] })
    }))
  it.effect("marks the last run done when its tail exactly fills the page", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(3), entry(8, b)])
      expect((yield* server.read({ ...request, limit: 2 })).done).toBe(true)
    }))
  it.effect("preserves an incomplete status reported before a later complete run", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([], {
        ids: [a, b],
        overrides: { entries: ({ runId }) => Effect.succeed({ entries: [entry(1, runId)], hasMore: runId === a }) }
      })
      expect(yield* server.read(request)).toMatchObject({ entries: [entry(1), entry(1, b)], done: false })
    }))
  it.effect("resumes sparse sequences by sequence number rather than row count", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(0), entry(100), entry(300)])
      const page = yield* server.read({ ...request, limit: 2 })
      expect(page.cursors).toEqual([cursor(100)])
      expect((yield* server.read({ ...request, cursors: page.cursors })).entries).toEqual([entry(300)])
    }))
  it.effect("returns no partial response if a later journal fails", () =>
    Effect.gen(function*() {
      const cause = new Journal.JournalError({ code: "journal_closed", message: "offline" })
      const server = yield* serverFor([], {
        ids: [a, b],
        overrides: {
          entries: ({ runId }) =>
            runId === b ? Effect.fail(cause) : Effect.succeed({ entries: [entry(2)], hasMore: false })
        }
      })
      expect((yield* Effect.flip(server.read(request))).cause).toBe(cause)
    }))
  it.effect("accepts an exact byte budget across multiple runs", () =>
    Effect.gen(function*() {
      const rows = [entry(0, a, "Résumé"), entry(1, b, "☀")]
      const server = yield* serverFor(rows, { maxFrameBytes: encodedByteLength(rows[0]) + encodedByteLength(rows[1]) })
      expect((yield* server.read(request)).entries).toEqual(rows)
    }))
  it.effect("does not reset a page byte budget at run boundaries", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(1), entry(1, b)], { maxFrameBytes: encodedByteLength(entry(1)) })
      expect((yield* Effect.flip(server.read(request))).code).toBe("frame_too_large")
    }))
})

describe("Subscription windows", () => {
  it.effect("uses the first supplied cursor for an ambiguous resumed live request", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(4), entry(9)])
      expect(yield* Stream.runCollect(server.subscribe({ ...follow, cursors: [cursor(3), cursor(8)] }))).toEqual([
        frame(4, 4, [4]),
        frame(5, 9, [9])
      ])
    }))
  it.effect("uses a separate interval origin for each catalog run", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(6), entry(20, b)])
      const frames = yield* Stream.runCollect(
        server.subscribe({ ...follow, scope: workspace, cursors: [cursor(1), cursor(13, b)] })
      )
      expect(frames).toHaveLength(2)
      expect(frames).toContainEqual(frame(2, 6, [6]))
      expect(frames).toContainEqual(frame(14, 20, [20], b))
    }))
  it.effect("does not carry subscription credit across calls", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(0), entry(1)])
      const first = yield* Stream.runCollect(server.subscribe({ ...follow, credit: 1 }))
      const next = yield* Stream.runCollect(server.subscribe({ ...follow, credit: 1, cursors: [cursor(0)] }))
      expect([...first, ...next]).toEqual([frame(0, 0, [0]), frame(1, 1, [1])])
    }))
  it.effect("reinitializes covered intervals when replaying a finite stream", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(3), entry(8)])
      const stream = server.subscribe(follow)
      const before = yield* Stream.runCollect(stream)
      expect(yield* Stream.runCollect(stream)).toEqual(before)
      expect(before[0]).toEqual(frame(0, 3, [3]))
    }))
  it.effect("ends without synthetic frames when the resumed finite journal is exhausted", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(2)])
      expect(yield* Stream.runCollect(server.subscribe({ ...follow, cursors: [cursor(2)] }))).toEqual([])
    }))
  it.effect("limits live bytes per entry even when multiple entries arrive in one chunk", () =>
    Effect.gen(function*() {
      const server = yield* serverFor([entry(0), entry(1)], { maxFrameBytes: encodedByteLength(entry(0)) })
      expect(yield* Stream.runCollect(server.subscribe(follow))).toEqual([frame(0, 0, [0]), frame(1, 1, [1])])
    }))
  it.effect("maps live journal errors while retaining the original failure", () =>
    Effect.gen(function*() {
      const cause = new Journal.JournalError({ code: "journal_closed", message: "stream offline" })
      const server = yield* serverFor([], { overrides: { stream: () => Stream.fail(cause) } })
      const error = yield* Effect.flip(Stream.runCollect(server.subscribe(follow)))
      expect(error).toMatchObject({ code: "unknown", message: "stream offline" })
      expect(error.cause).toBe(cause)
    }))
})
