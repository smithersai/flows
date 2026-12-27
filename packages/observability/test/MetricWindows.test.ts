import { expect, it } from "@effect/vitest"
import { Effect, Metric } from "effect"
import * as Instruments from "../src/Metric.ts"
import * as Resource from "../src/Resource.ts"

const isolated = <A>(body: Effect.Effect<A>) => body.pipe(Effect.provideService(Metric.MetricRegistry, new Map()))

// Reusing a previously observed Effect instrument can retain its cached state.
// Bind a fresh reporting label before the first read in every example.
const windowMetrics = (window: string) => {
  const label = { window }
  return {
    activeSeats: Metric.withAttributes(Instruments.activeSeats, label),
    runThroughput: Metric.withAttributes(Instruments.runThroughput, label),
    cacheHits: Metric.withAttributes(Instruments.cacheHits, label),
    cacheMisses: Metric.withAttributes(Instruments.cacheMisses, label),
    cacheHitRate: Metric.withAttributes(Instruments.cacheHitRate, label),
    quotaParks: Metric.withAttributes(Instruments.quotaParks, label)
  }
}
const check = (name: string, body: (m: ReturnType<typeof windowMetrics>) => Effect.Effect<void>) =>
  it.effect(name, () => isolated(body(windowMetrics(name))))
check("new sessions begin with zero completed runs", M =>
  Effect.gen(function*() {
    expect((yield* Metric.value(M.runThroughput)).count).toBe(0)
  }))
check("successive completion batches accumulate", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.runThroughput, 2)
    yield* Metric.update(M.runThroughput, 3)
    expect((yield* Metric.value(M.runThroughput)).count).toBe(5)
  }))
check("batch completions from multiple lanes share one throughput counter", M =>
  Effect.gen(function*() {
    yield* Effect.forEach([2, 1, 3, 5], n => Metric.update(M.runThroughput, n), { concurrency: "unbounded" })
    expect((yield* Metric.value(M.runThroughput)).count).toBe(11)
  }))
check("a park does not increment finished runs", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.quotaParks, 3)
    expect((yield* Metric.value(M.runThroughput)).count).toBe(0)
  }))
check("repeated quota pauses are counted even when seats stay fixed", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.activeSeats, 1)
    yield* Metric.update(M.quotaParks, 1)
    yield* Metric.update(M.quotaParks, 2)
    expect((yield* Metric.value(M.quotaParks)).count).toBe(3)
    expect((yield* Metric.value(M.activeSeats)).value).toBe(1)
  }))
check("seat release replaces the previous observation instead of adding it", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.activeSeats, 5)
    yield* Metric.update(M.activeSeats, 2)
    expect((yield* Metric.value(M.activeSeats)).value).toBe(2)
  }))
check("the last seat can be released to zero", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.activeSeats, 1)
    yield* Metric.update(M.activeSeats, 0)
    expect((yield* Metric.value(M.activeSeats)).value).toBe(0)
  }))
check("a miss between two hits leaves both totals intact", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.cacheHits, 1)
    yield* Metric.update(M.cacheMisses, 3)
    yield* Metric.update(M.cacheHits, 4)
    expect((yield* Metric.value(M.cacheHits)).count).toBe(5)
    expect((yield* Metric.value(M.cacheMisses)).count).toBe(3)
  }))
check("a hit-rate sample is the last window rather than an average across windows", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.cacheHitRate, 1)
    yield* Metric.update(M.cacheHitRate, 0.125)
    expect((yield* Metric.value(M.cacheHitRate)).value).toBe(0.125)
  }))
check("refreshing a rate leaves lifetime cache counters intact", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.cacheMisses, 7)
    yield* Metric.update(M.cacheHits, 1)
    yield* Metric.update(M.cacheHitRate, 0)
    expect((yield* Metric.value(M.cacheMisses)).count).toBe(7)
    expect((yield* Metric.value(M.cacheHits)).count).toBe(1)
  }))
check("recording another lookup does not silently recompute a reported window rate", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.cacheHitRate, 0.5)
    yield* Metric.update(M.cacheHits, 20)
    expect((yield* Metric.value(M.cacheHitRate)).value).toBe(0.5)
  }))
check(
  "reading an earlier counter snapshot after a new update preserves its original total",
  M =>
    Effect.gen(function*() {
      yield* Metric.update(M.cacheHits, 2)
      const sample = yield* Metric.value(M.cacheHits)
      yield* Metric.update(M.cacheHits, 5)
      expect(sample.count).toBe(2)
    })
)
check("a new reporting window starts with its own throughput", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.runThroughput, 7)
    expect((yield* Metric.value(windowMetrics("idle").runThroughput)).count).toBe(0)
  }))
check("a second pool cannot overwrite the primary seat gauge", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.activeSeats, 9)
    yield* Metric.update(windowMetrics("secondary").activeSeats, 2)
    expect((yield* Metric.value(M.activeSeats)).value).toBe(9)
  }))
check("a provider can resume the same registry after a scope change", M =>
  Effect.gen(function*() {
    const registry = new Map()
    yield* Metric.update(M.cacheHits, 7).pipe(Effect.provideService(Metric.MetricRegistry, registry))
    expect((yield* Metric.value(M.cacheHits).pipe(Effect.provideService(Metric.MetricRegistry, registry))).count).toBe(
      7
    )
  }))
check("a failed action does not erase an observed quota park", M =>
  Effect.gen(function*() {
    yield* Effect.flip(Metric.update(M.quotaParks, 1).pipe(Effect.andThen(Effect.fail("stopped"))))
    expect((yield* Metric.value(M.quotaParks)).count).toBe(1)
  }))
check("cache counters stay independent between concurrent pools", () =>
  Effect.gen(function*() {
    const counts = yield* Effect.forEach([3, 7], n => {
      const misses = windowMetrics("pool-" + n).cacheMisses
      return Metric.update(misses, n).pipe(Effect.andThen(Metric.value(misses)))
    }, { concurrency: "unbounded" })
    expect(counts.map(c => c.count)).toEqual([3, 7])
  }))
check("the registry and named export refer to the same rate instrument", M =>
  Effect.gen(function*() {
    yield* Metric.update(M.cacheHitRate, 0.625)
    expect(Instruments.registry.cacheHitRate).toBe(Instruments.cacheHitRate)
    expect((yield* Metric.value(M.cacheHitRate)).value).toBe(0.625)
  }))

const identity = Resource.configToAttributes
const config = { serviceName: "build", serviceVersion: "1.0.0" }
it("omitting a service version does not invent a deploy version", () => {
  expect(identity({ serviceName: "only" })).not.toHaveProperty(["service.version"])
})
it("an explicit empty version fails conversion", () => {
  expect(() => identity({ serviceName: "build", serviceVersion: "" })).toThrow()
})
it("resource layers reject invalid metadata before starting an exporter", () => {
  expect(() => Resource.layer({ serviceName: "" })).toThrow()
})
it("a service version is required to be textual when present", () => {
  expect(() => identity({ ...config, serviceVersion: 7 as unknown as string })).toThrow()
})
it("a resource attribute cannot replace the required service name", () => {
  expect(() => identity({ attributes: { "service.name": "shadow" } } as unknown as Resource.Configuration)).toThrow()
})
it("preserves Unicode service identity without normalizing separators", () => {
  const name = "队列/étape-1 🚂"
  expect(identity({ serviceName: name })["service.name"]).toBe(name)
})
it("preserves build metadata in a prerelease identifier", () => {
  expect(identity({ ...config, serviceVersion: "1.0.0-rc.1+sha.3" })["service.version"]).toBe("1.0.0-rc.1+sha.3")
})
it("custom resource attributes are flat keys, including embedded dots", () => {
  const attributes = { "deployment.zone": "east", "deployment.zone.id": "7" }
  expect(identity({ ...config, attributes })).toMatchObject(attributes)
})
it("treats service attributes as immutable caller input", () => {
  const attributes = Object.freeze({ "deployment.zone": "east" })
  expect(identity({ ...config, attributes })["deployment.zone"]).toBe("east")
  expect(Object.keys(attributes)).toEqual(["deployment.zone"])
})
it("each conversion snapshots the application attributes", () => {
  const attributes = { lane: "primary" }
  const first = identity({ ...config, attributes })
  attributes.lane = "secondary"
  expect(first.lane).toBe("primary")
  expect(identity({ ...config, attributes }).lane).toBe("secondary")
})
it("keeps boolean and numeric telemetry attributes without stringifying them", () => {
  expect(identity({ ...config, attributes: { draining: false, count: 0 } })).toMatchObject({
    draining: false,
    count: 0
  })
})
it("resource names stay local when callers reuse an attribute bag", () => {
  const attributes = { deployment: "production" }
  identity({ serviceName: "one", attributes })
  expect(identity({ serviceName: "two", attributes })["service.name"]).toBe("two")
  expect(attributes).toEqual({ deployment: "production" })
})
