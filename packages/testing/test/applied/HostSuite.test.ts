import * as TestHost from "@smthrs/kernel/test/TestHost"
import { Effect, FileSystem, Layer } from "effect"
import { describe, expect, it } from "vitest"
import * as HostSuite from "../../src/HostSuite.ts"

const profile: HostSuite.HostProfile = {
  fileSystem: { supported: true },
  path: { supported: true },
  shell: { supported: true },
  jj: { supported: false, code: "not_installed" },
  httpTransport: { supported: false, code: "TransportError" },
  clock: { supported: true },
  random: { supported: true }
}

describe("TestHost HostSuite", () => {
  for (const testCase of HostSuite.hostSuite(TestHost.TestHost, profile)) {
    it(testCase.name, () => Effect.runPromise(testCase.run))
  }
})

describe("HostSuite scratch ownership", () => {
  it.each(["occupied", "rejected", "mismatch", "created"] as const)(
    "protects the probe path on %s",
    async (scenario) => {
      const calls: Array<string> = []
      let contents: string | undefined = scenario === "occupied" ? "existing" : undefined
      const fs = FileSystem.makeNoop({
        exists: () => Effect.sync(() => contents !== undefined),
        writeFile: (_, data, options) =>
          Effect.suspend(() => {
            calls.push(`write:${options?.flag}`)
            if (scenario === "rejected") {
              // Another caller claimed the path after the initial check.
              contents = "existing"
              return Effect.die("exclusive creation failed")
            }
            contents = new TextDecoder().decode(data)
            return Effect.void
          }),
        readFile: () => Effect.sync(() => new TextEncoder().encode(scenario === "mismatch" ? "unexpected" : contents)),
        remove: () =>
          Effect.sync(() => {
            calls.push("remove")
            contents = undefined
          })
      })
      const bundle = Layer.merge(TestHost.TestHost, Layer.succeed(FileSystem.FileSystem)(fs))
      const probe = HostSuite.hostSuite(bundle, profile).find((item) => item.name === "FileSystem round-trips")!
      const exit = await Effect.runPromiseExit(probe.run)
      expect(contents).toBe(scenario === "occupied" || scenario === "rejected" ? "existing" : undefined)
      expect(exit._tag).toBe(scenario === "created" ? "Success" : "Failure")
      expect(calls).toEqual(
        scenario === "occupied" ? [] : scenario === "rejected" ? ["write:wx"] : ["write:wx", "remove"]
      )
    }
  )
})
