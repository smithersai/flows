import { Capability, CapabilityPattern } from "@smthrs/capability/Capability"
import { Effect } from "effect"
import type { GrantEvent } from "../src/GrantEvent.ts"
import * as Store from "../src/GrantStore.ts"
import * as Workspace from "../src/Workspace.ts"

export const read = (name: string) => new Capability({ action: "fs:read", resource: "/work/" + name })
export const a = read("a.txt")
export const b = read("b.txt")
export const pattern = (cap: Capability) => new CapabilityPattern({ action: cap.action, resource: cap.resource })
export const pa = pattern(a)
export const pb = pattern(b)
export const allReads = new CapabilityPattern({ action: "fs:read", resource: "/work/**" })
export const envelope = { planDigest: "plan", patterns: [pa] }
export const make = (options: Store.MakeOptions = {}) =>
  Store.make({ runId: "job", planDigest: "plan", ...options }).pipe(Effect.provide(Workspace.layer("/work")))
export const recording = (options: Store.MakeOptions = {}) =>
  Effect.gen(function*() {
    const events: GrantEvent[] = []
    const s = yield* make({
      ...options,
      persist: (event) =>
        Effect.sync(() => {
          events.push(event)
        })
    })
    return { events, s }
  })

// Wait for a newly allocated id, even if older entries are still pending.
export const ask = (s: Store.Service, capability = a, meta?: Record<string, unknown>) =>
  Effect.gen(function*() {
    const before = new Set((yield* s.list).map((entry) => entry.requestId))
    const fiber = yield* s.check(capability, meta).pipe(Effect.forkChild({ startImmediately: true }))
    for (let round = 0; round < 100; round++) {
      const entry = (yield* s.list).find((item) => !before.has(item.requestId))
      if (entry !== undefined) return { id: entry.requestId, fiber, entry }
      if (fiber.pollUnsafe() !== undefined) break
      yield* Effect.yieldNow
    }
    throw new Error("expected a new pending request")
  })
