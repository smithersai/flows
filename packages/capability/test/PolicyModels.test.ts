import { Option, Schema } from "effect"
import { FastCheck as fc } from "effect/testing"
import { expect, it } from "vitest"
import * as C from "../src/Capability.ts"
import * as P from "../src/Permission.ts"
import { actions, pattern, read, request, restored, rule } from "./PolicyFixture.ts"

const choices = ["ask", "deny", "allow"] as const
const alphabet = [...choices, "unrelated"] as const
type Step = typeof alphabet[number]
const asRule = (value: Step) => value === "unrelated" ? rule("deny", "fs:write") : rule(value)
const final = (values: ReadonlyArray<Step>) => [...values].reverse().find((value) => value !== "unrelated")
const sequences = (size: number): Step[][] =>
  size === 0 ? [[]] : sequences(size - 1).flatMap((prev) => alphabet.map((value) => [...prev, value]))
const opts = { seed: Number(process.env.FC_SEED ?? 61379), numRuns: 100 }

it("last applicable configured decision and last effective override agree for all four-rule traces and cuts", () => {
  for (const seq of sequences(4)) {
    for (let split = 0; split <= seq.length; split++) {
      const config = seq.slice(0, split)
      const runtime = seq.slice(split)
      const expected = final(config) === "deny" ? "deny" : final(seq) ?? "ask"
      expect(P.evaluate([config.map(asRule), runtime.map(asRule)], read)).toBe(expected)
    }
  }
})
it("every partition of a three-rule runtime history has the same effective choice", () => {
  for (const seq of sequences(3)) {
    for (let mask = 0; mask < 4; mask++) {
      const scopes: P.Rule[][] = [[]]
      for (const [n, value] of seq.entries()) {
        if (n > 0 && mask & (1 << (n - 1))) scopes.push([])
        scopes[scopes.length - 1]!.push(asRule(value))
      }
      expect(P.evaluate([[], ...scopes], read)).toBe(final(seq) ?? "ask")
    }
  }
})
it("all pairs of concrete operations match an exact action iff they are identical", () => {
  for (const action of actions) {
    for (const actual of actions) {
      const p = pattern(action, "same")
      expect(C.matches(p, C.make(actual, "same"))).toBe(action === actual)
      expect(C.subsumes(p, pattern(actual, "same"))).toBe(action === actual)
    }
  }
})
it("for every namespace and action, wildcard membership agrees with the parsed namespace", () => {
  const groups: C.PatternAction[] = ["fs:*", "jj:*", "proc:*", "model:*", "net:*", "*"]
  for (const group of groups) {
    for (const action of actions) {
      const item = C.make(action, "item")
      const member = group === "*" || group.split(":")[0] === action.split(":")[0]
      expect(C.matches(pattern(group, "**"), item)).toBe(member)
      expect(P.evaluate([[rule("allow", group)]], item)).toBe(member ? "allow" : "ask")
    }
  }
})
it("all 27 combinations of exact, scoped and global selectors compose transitively on three nested resources", () => {
  const levels: C.PatternAction[] = ["*", "fs:*", "fs:read"]
  for (const a of levels) {
    for (const b of levels) {
      for (const c of levels) {
        const root = pattern(a, "**"), middle = pattern(b, "docs/**"), leaf = pattern(c, "docs/a")
        if (C.subsumes(root, middle) && C.subsumes(middle, leaf)) expect(C.subsumes(root, leaf)).toBe(true)
        expect(C.subsumes(root, leaf)).toBe(levels.indexOf(a) <= levels.indexOf(c))
      }
    }
  }
})
it("all classified operations have a stable tier and idempotency rule in two workspaces", () => {
  const sealed = new Set(["fs:read", "model:call", "jj:status", "jj:diff", "net:get"])
  for (const action of actions) {
    for (const workspaceRoot of ["/docs", "/code"]) {
      const irreversible = action === "net:post" || action === "proc:spawn" ||
        (action === "fs:write" && workspaceRoot === "/code")
      const tier = C.tierOf(C.make(action, "/docs/readme"), { workspaceRoot })
      expect(tier).toBe(sealed.has(action) ? "sealed" : irreversible ? "irreversible" : "compensable")
      expect(C.requiresIdempotencyKey(tier)).toBe(irreversible)
    }
  }
})

const history = fc.array(fc.constantFrom(...alphabet), { maxLength: 30 })
it("duplicating a configured policy in place leaves every verdict unchanged", () => {
  fc.assert(
    fc.property(history, history, (base, runtime) => {
      const rules = base.map(asRule)
      const later = runtime.map(asRule)
      expect(P.evaluate([[...rules, ...rules], later], read)).toBe(P.evaluate([rules, later], read))
    }),
    opts
  )
})
it("interleaving unrelated decisions leaves a multi-scope policy unchanged", () => {
  fc.assert(
    fc.property(fc.array(history, { maxLength: 6 }), (scopes) => {
      const policy = scopes.map((scope) => scope.map(asRule))
      const extra = policy.map((scope) => scope.flatMap((r) => [r, rule("ask", "jj:status"), rule("deny", "net:*")]))
      expect(P.evaluate(extra, read)).toBe(P.evaluate(policy, read))
    }),
    opts
  )
})
it("a policy survives a journal codec round trip with order and multiplicity intact", () => {
  const codec = Schema.Array(P.Rule)
  fc.assert(
    fc.property(history, (seq) => {
      const rules = seq.map(asRule)
      const decoded = Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(rules))))
      expect(decoded).toEqual(rules)
      expect(P.evaluate([decoded], read)).toBe(P.evaluate([rules], read))
    }),
    opts
  )
})
it("every generated request preserves its metadata and response identity through host projection", () => {
  fc.assert(
    fc.property(fc.string(), fc.array(fc.integer()), (key, values) => {
      const issue = request({ requestId: key, meta: { values } })
      expect(restored(issue)).toBe(issue)
      expect(restored(issue)).toMatchObject({ requestId: key, meta: { values } })
    }),
    opts
  )
})
it("arbitrary display separators are escaped without modifying the recorded reason", () => {
  const segment = fc.constantFrom("a", "\r", "\n", "\u2028", "\u2029", "λ", "\\")
  fc.assert(
    fc.property(fc.array(segment, { maxLength: 60 }), (units) => {
      const reason = units.join("")
      const error = P.permissionDenied(read, reason)
      expect(P.formatError(error)).not.toMatch(/[\r\n\u2028\u2029]/u)
      expect(restored(error)).toMatchObject({ reason })
    }),
    opts
  )
})
it("resource codec stability includes multiple empty colon-delimited components", () => {
  fc.assert(
    fc.property(fc.constantFrom(...actions), fc.array(fc.string(), { maxLength: 16 }), (action, segments) => {
      const original = C.make(action, segments.join(":"))
      const item = Option.getOrThrow(C.parse(C.format(original)))
      expect(Schema.encodeSync(C.Capability)(item)).toEqual({ action, resource: original.resource })
    }),
    opts
  )
})
