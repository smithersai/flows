import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs"
import { InMemoryMetricExporter } from "@opentelemetry/sdk-metrics"
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base"
import { Effect } from "effect"
import { describe, expect, it, vi } from "vitest"
import * as BrowserOtel from "../src/BrowserOtel.ts"
import * as NodeOtel from "../src/NodeOtel.ts"

// SDK shutdown can flush metrics even before the first interval. Keep the
// processors and readers real, but replace the HTTP exporters in these tests.
vi.mock("@opentelemetry/exporter-trace-otlp-http", () => ({
  OTLPTraceExporter: vi.fn(function() {
    return new InMemorySpanExporter()
  })
}))
vi.mock("@opentelemetry/exporter-logs-otlp-http", () => ({
  OTLPLogExporter: vi.fn(function() {
    return new InMemoryLogRecordExporter()
  })
}))
vi.mock("@opentelemetry/exporter-metrics-otlp-http", () => ({
  OTLPMetricExporter: vi.fn(function() {
    return new InMemoryMetricExporter(0)
  })
}))

describe("host layer resource validation", () => {
  const invalid = [{ serviceName: "" }, { serviceName: "flows-test", serviceVersion: "" }]
  it.each(invalid)("rejects invalid metadata %j in Node", (resource) => {
    expect(() => NodeOtel.layerOtel({ endpoint: "http://collector.invalid", resource })).toThrow()
  })
  it.each(invalid)("rejects invalid metadata %j in the browser", (resource) => {
    expect(() => BrowserOtel.layerOtel({ resource })).toThrow()
  })
})

describe("NodeOtel.layerOtel", () => {
  it("builds and releases the three-signal layer", async () => {
    const result = await Effect.runPromise(
      Effect.succeed("ok").pipe(
        Effect.provide(NodeOtel.layerOtel({
          endpoint: "http://collector.invalid:4318/",
          resource: { serviceName: "flows-test", serviceVersion: "1" }
        })),
        Effect.scoped
      )
    )
    expect(result).toBe("ok")
    expect(OTLPTraceExporter).toHaveBeenCalledWith({ url: "http://collector.invalid:4318/v1/traces" })
    expect(OTLPLogExporter).toHaveBeenCalledWith({ url: "http://collector.invalid:4318/v1/logs" })
    expect(OTLPMetricExporter).toHaveBeenCalledWith({ url: "http://collector.invalid:4318/v1/metrics" })
  })

  it("honours an explicit metric export interval", async () => {
    const result = await Effect.runPromise(
      Effect.succeed("ok").pipe(
        Effect.provide(NodeOtel.layerOtel({
          endpoint: "http://collector.invalid:4318",
          resource: { serviceName: "flows-test" },
          exportIntervalMillis: 60_000,
          shutdownTimeout: "10 millis"
        })),
        Effect.scoped
      )
    )
    expect(result).toBe("ok")
  })
})

describe("BrowserOtel.layerOtel", () => {
  it("builds and releases a layer with no caller-supplied processors", async () => {
    const result = await Effect.runPromise(
      Effect.succeed("ok").pipe(
        Effect.provide(BrowserOtel.layerOtel({
          resource: { serviceName: "flows-test", serviceVersion: "1" }
        })),
        Effect.scoped
      )
    )
    expect(result).toBe("ok")
  })
})
