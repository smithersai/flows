import { expect, it } from "@effect/vitest"
import { Effect, Logger, Metric, References } from "effect"
import { FastCheck as fc } from "effect/testing"
import * as Log from "../src/Logger.ts"
import * as M from "../src/Metric.ts"
import * as Resource from "../src/Resource.ts"

const events = [Effect.logDebug("d"), Effect.logInfo("i"), Effect.logError("e")] as const
const keys = ["d", "i", "e"]
const thresholds = ["Debug", "Info", "Error", "None"] as const
const route = (sequence: number[], minimum: number) =>
  Effect.gen(function*() {
    const messages: unknown[] = []
    const logger = Logger.make<unknown, void>(o => {
      messages.push(o.message)
    })
    yield* Effect.forEach(sequence, i => events[i]!, { discard: true }).pipe(
      Effect.provide(Log.layer(logger, { minimumLogLevel: thresholds[minimum]! }))
    )
    return messages
  })

it.effect("every three-event severity history respects each of four minimums", () =>
  Effect.gen(function*() {
    for (let code = 0; code < 27; code++) {
      const history = [code % 3, Math.floor(code / 3) % 3, Math.floor(code / 9)]
      for (let i = 0; i < 4; i++) {
        expect(yield* route(history, i)).toEqual(history.filter(n => n >= i).map(n => [keys[n]]))
      }
    }
  }))
it.effect("all three-layer replacement and merging choices admit exactly the surviving sinks", () =>
  Effect.gen(function*() {
    for (let mask = 0; mask < 8; mask++) {
      const seen: number[] = []
      const sink = (n: number) =>
        Logger.make<unknown, void>(() => {
          seen.push(n)
        })
      const base = Log.layer(sink(0))
      const layers = [1, 2, 3].map(n => Log.layer(sink(n), { mergeWithExisting: Boolean(mask & (1 << (n - 1))) }))
      yield* Effect.logInfo("call").pipe(
        Effect.provide(layers[2]!),
        Effect.provide(layers[1]!),
        Effect.provide(layers[0]!),
        Effect.provide(base)
      )
      const expected = [3]
      for (let n = 2; n >= 0 && (mask & (1 << n)); n--) expected.unshift(n)
      expect(seen.sort()).toEqual(expected)
    }
  }))
it.effect("all nested threshold pairs restore the outer threshold", () =>
  Effect.gen(function*() {
    const sink = Logger.make<unknown, void>(() => {})
    for (const outer of thresholds) {
      for (const inner of thresholds) {
        const actual = yield* Effect.gen(function*() {
          const before = yield* References.MinimumLogLevel
          const nested = yield* References.MinimumLogLevel.pipe(
            Effect.provide(Log.layer(sink, { minimumLogLevel: inner }))
          )
          return [before, nested, yield* References.MinimumLogLevel]
        }).pipe(Effect.provide(Log.layer(sink, { minimumLogLevel: outer })))
        expect(actual).toEqual([outer, inner, outer])
      }
    }
  }))
it("the service and version validation domains agree across both exposed constructors", () => {
  for (const serviceName of ["", "a", "svc/λ"]) {
    for (const version of [undefined, "", "0", "release"]) {
      const input = { serviceName, ...(version === undefined ? {} : { serviceVersion: version }) }
      for (const convert of [Resource.layer, Resource.configToAttributes]) {
        if (serviceName === "" || version === "") expect(() => convert(input)).toThrow()
        else expect(() => convert(input)).not.toThrow()
      }
    }
  }
})

const sample = <A>(generator: fc.Arbitrary<A>) =>
  fc.sample(generator, { seed: Number(process.env.FC_SEED ?? 41329), numRuns: 40 })
const history = fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 40 })
it.effect("raising the threshold projects arbitrary accepted records without reordering", () =>
  Effect.gen(function*() {
    for (const events of sample(history)) {
      const filtered = yield* route(events, 1)
      expect(filtered).toEqual((yield* route(events, 0)).filter(r => Array.isArray(r) && r[0] !== "d"))
    }
  }))
it.effect("a fresh sink after a batch split preserves the accepted stream", () =>
  Effect.gen(function*() {
    for (const [rows, split] of sample(fc.tuple(history, fc.nat({ max: 40 })))) {
      const left = yield* route(rows.slice(0, split), 1)
      const right = yield* route(rows.slice(split), 1)
      expect([...left, ...right]).toEqual(yield* route(rows, 1))
    }
  }))
it.effect("generated batches of completions and seat samples agree with a sum and last-value model", () =>
  Effect.gen(function*() {
    let index = 0
    for (
      const rows of sample(
        fc.array(fc.tuple(fc.nat({ max: 100 }), fc.nat({ max: 10 })), { minLength: 1, maxLength: 30 })
      )
    ) {
      const label = { batch: String(index++) }
      const counter = Metric.withAttributes(M.runThroughput, label)
      const gauge = Metric.withAttributes(M.activeSeats, label)
      for (const [n, active] of rows) {
        yield* Metric.update(counter, n)
        yield* Metric.update(gauge, active)
      }
      expect((yield* Metric.value(counter)).count).toBe(rows.reduce((sum, [n]) => sum + n, 0))
      expect((yield* Metric.value(gauge)).value).toBe(rows[rows.length - 1]![1])
    }
  }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())))
it("generated identity strings and custom dimensions survive conversion", () => {
  for (
    const [name, version, region] of sample(
      fc.tuple(fc.string({ minLength: 1 }), fc.string({ minLength: 1 }), fc.string())
    )
  ) {
    expect(Resource.configToAttributes({ serviceName: name, serviceVersion: version, attributes: { region } }))
      .toMatchObject({ "service.name": name, "service.version": version, region })
  }
})
