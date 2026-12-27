import { expect, it } from "@effect/vitest"
import { Effect, Metric } from "effect"
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient"
import * as M from "../src/Metric.ts"
import * as Otlp from "../src/Otlp.ts"

interface Post {
  path: string
  headers: Headers
  method: string
  body: string
}
const observe = <A>(program: Effect.Effect<A>, options: Partial<Otlp.Options> = {}) =>
  Effect.gen(function*() {
    const posts: Post[] = []
    const fetch: typeof globalThis.fetch = (url, init) => {
      const body = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array)
      posts.push({
        path: new URL(String(url)).pathname,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body
      })
      return Promise.resolve(new Response("{}"))
    }
    const value = yield* program.pipe(
      Effect.provide(
        Otlp.layerFetch({ baseUrl: "https://collector.invalid/service", exportInterval: "1 hour", ...options })
      ),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(Metric.MetricRegistry, new Map())
    )
    return { posts, value }
  })
const log = Effect.logInfo("write-event")
const metric = Metric.update(M.cacheHits, 7)
const trace = Effect.void.pipe(Effect.withSpan("cache.lookup"))
const batch = Effect.gen(function*() {
  yield* log
  yield* metric
  yield* trace
  return 42
})
const pick = (posts: Post[], kind: string) => {
  const found = posts.filter(p => p.path.endsWith("/v1/" + kind))
  expect(found.length).toBeGreaterThan(0)
  return found.map(p => p.body).join("\n")
}
const resource = (body: string) => {
  const data = JSON.parse(body) as Record<
    string,
    Array<{ resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> } }>
  >
  return Object.fromEntries(Object.values(data)[0]![0]!.resource.attributes.map(a => [a.key, a.value.stringValue]))
}

it.effect("signals use POST even when the layer closes before the first interval", () =>
  Effect.gen(function*() {
    const { posts } = yield* observe(batch)
    expect(posts.length).toBeGreaterThan(0)
    expect([...new Set(posts.map(p => p.method))]).toEqual(["POST"])
  }))
it.effect("every signal declares JSON content to the transport", () =>
  Effect.gen(function*() {
    const { posts } = yield* observe(batch)
    expect(posts.length).toBeGreaterThan(0)
    for (const p of posts) expect(p.headers.get("content-type")).toContain("application/json")
  }))
it.effect("a tracing-only caller flushes the completed span on release", () =>
  Effect.gen(function*() {
    expect(pick((yield* observe(trace)).posts, "traces")).toContain("cache.lookup")
  }))
it.effect("a short-lived layer sends its last log exactly once", () =>
  Effect.gen(function*() {
    const data = pick((yield* observe(log)).posts, "logs")
    expect(data.match(/write-event/g)).toHaveLength(1)
  }))
it.effect("attaches an override header to every enabled signal", () =>
  Effect.gen(function*() {
    const { posts } = yield* observe(batch, { headers: { "x-trace-group": "one" } })
    for (const k of ["logs", "metrics", "traces"]) pick(posts, k)
    for (const p of posts) expect(p.headers.get("x-trace-group")).toBe("one")
  }))
it.effect("a version override leaves the default service name intact", () =>
  Effect.gen(function*() {
    const { posts } = yield* observe(metric, { serviceVersion: "9.2+local" })
    expect(resource(pick(posts, "metrics"))).toMatchObject({ "service.name": "flows", "service.version": "9.2+local" })
  }))
it.effect("a service name override retains the default package version", () =>
  Effect.gen(function*() {
    const { posts } = yield* observe(log, { serviceName: "dashboard" })
    expect(resource(pick(posts, "logs"))).toMatchObject({
      "service.name": "dashboard",
      "service.version": Otlp.defaultServiceVersion
    })
  }))
it.effect("resource dimensions survive on every channel", () =>
  Effect.gen(function*() {
    const { posts } = yield* observe(batch, { attributes: { "deployment.ring": "canary" } })
    for (const name of ["logs", "metrics", "traces"]) {
      expect(resource(pick(posts, name))["deployment.ring"]).toBe("canary")
    }
  }))
it.effect("collector routing headers are separate from the signal resource", () =>
  Effect.gen(function*() {
    const { posts } = yield* observe(trace, { headers: { "x-lane": "route-only" } })
    expect(pick(posts, "traces")).not.toContain("route-only")
  }))
it.effect("sequential instances do not reuse the previous header bag", () =>
  Effect.gen(function*() {
    const first = yield* observe(log, { headers: { "x-lane": "route" } })
    const second = yield* observe(log)
    expect(first.posts.find(p => p.path.endsWith("/logs"))!.headers.get("x-lane")).toBe("route")
    expect(second.posts.find(p => p.path.endsWith("/logs"))!.headers.has("x-lane")).toBe(false)
  }))
it.effect("collector base paths remain scoped to their layer", () =>
  Effect.gen(function*() {
    const { posts } = yield* observe(log, { baseUrl: "https://collector.invalid/zone/eu" })
    expect(posts.map(p => p.path)).toContain("/zone/eu/v1/logs")
    expect(posts.some(p => p.path.startsWith("/service/"))).toBe(false)
  }))
it.effect("separate collectors cannot observe a previous logger's pending records", () =>
  Effect.gen(function*() {
    const a = yield* observe(Effect.logInfo("first-only"))
    const b = yield* observe(Effect.logInfo("second-only"))
    expect(pick(a.posts, "logs")).toContain("first-only")
    expect(pick(b.posts, "logs")).not.toContain("first-only")
  }))
it.effect("a merged telemetry batch preserves the caller's success value", () =>
  Effect.gen(function*() {
    expect((yield* observe(batch)).value).toBe(42)
  }))
it.effect("concurrent named collectors keep independent service attributes", () =>
  Effect.gen(function*() {
    const results = yield* Effect.forEach(["a", "b"], serviceName => observe(trace, { serviceName }), {
      concurrency: "unbounded"
    })
    expect(results.map(x => resource(pick(x.posts, "traces"))["service.name"])).toEqual(["a", "b"])
  }))
it.effect("log annotations travel with records instead of changing the service identity", () =>
  Effect.gen(function*() {
    const body = pick((yield* observe(log.pipe(Effect.annotateLogs("lane", "interactive")))).posts, "logs")
    expect(body).toContain("interactive")
    expect(resource(body)).not.toHaveProperty("lane")
  }))
it.effect("an empty OTLP layer does not install a new metric registry", () =>
  Effect.gen(function*() {
    const registry = yield* Metric.MetricRegistry
    expect(yield* Metric.MetricRegistry.pipe(Effect.provide(Otlp.layerNoop))).toBe(registry)
  }))
it.effect("cache hit and miss instruments retain distinct wire identities", () =>
  Effect.gen(function*() {
    const hits = Metric.withAttributes(M.cacheHits, { suite: "lookup" })
    const misses = Metric.withAttributes(M.cacheMisses, { suite: "lookup" })
    const { posts } = yield* observe(Metric.update(hits, 7).pipe(Effect.andThen(Metric.update(misses, 4))))
    const data = pick(posts, "metrics")
    const names = Array.from(data.matchAll(/"name":"([^"]+)"/g), match => match[1])
    expect(names).toEqual(expect.arrayContaining(["flows/cache/hit", "flows/cache/miss"]))
  }))
it.effect("a log record is not promoted into an application span", () =>
  Effect.gen(function*() {
    const data = pick((yield* observe(batch)).posts, "traces")
    expect(data).not.toContain("write-event")
  }))
it.effect("the trace layer exports children alongside the surrounding operation", () =>
  Effect.gen(function*() {
    const data = pick((yield* observe(trace.pipe(Effect.withSpan("outer.operation")))).posts, "traces")
    expect(data).toContain("outer.operation")
    expect(data).toContain("cache.lookup")
  }))
it.effect("the logging exporter preserves the order of records in a single batch", () =>
  Effect.gen(function*() {
    const data = pick(
      (yield* observe(Effect.logInfo("start-one").pipe(Effect.andThen(Effect.logInfo("stop-two"))))).posts,
      "logs"
    )
    expect(data.indexOf("start-one")).toBeGreaterThanOrEqual(0)
    expect(data.indexOf("stop-two")).toBeGreaterThan(data.indexOf("start-one"))
  }))
