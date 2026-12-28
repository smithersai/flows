import { Crypto, Effect, Layer, PlatformError, Schema } from "effect"
import { Sha256 } from "../src/index.ts"

export const source = Schema.decodeUnknownEffect(Sha256)
export const read = Schema.decodeUnknownSync(Sha256.Digest)
export const sample = "0123456789abcdef".repeat(4)
export const octets = (value: number) => new Uint8Array(32).fill(value)
export const unavailable = PlatformError.systemError({
  _tag: "Unknown",
  module: "fixture",
  method: "digest",
  description: "adapter unavailable"
})

// Fixed replies supplied by a consumer. This fixture performs no hashing.
export function recorder(reply: Uint8Array | "unavailable" = octets(0xab)) {
  const calls: Array<{ algorithm: string; input: Uint8Array }> = []
  const service = Crypto.make({
    randomBytes: () => {
      throw new Error("unexpected randomness request")
    },
    digest: (algorithm, input) =>
      Effect.suspend(() => {
        calls.push({ algorithm, input: Uint8Array.from(input) })
        return reply === "unavailable" ? Effect.fail(unavailable) : Effect.succeed(reply)
      })
  })
  const layer = Layer.succeed(Crypto.Crypto, service)
  const decode = (input: unknown) => source(input).pipe(Effect.provideService(Crypto.Crypto, service))
  return { calls, service, layer, decode }
}
