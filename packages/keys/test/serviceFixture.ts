import { Crypto, Effect, Layer, PlatformError, Schema } from "effect"
import { Key } from "../src/index.ts"

// Observe the public service request without implementing a digest algorithm.
export const recorder = (reply: Uint8Array | "unavailable" = new Uint8Array(32)) => {
  const calls: Array<{ algorithm: string; bytes: Uint8Array }> = []
  const service = Crypto.make({
    randomBytes: () => {
      throw new Error("Key decoding must not request randomness")
    },
    digest: (algorithm, bytes) =>
      Effect.suspend(() => {
        calls.push({ algorithm, bytes: Uint8Array.from(bytes) })
        if (reply === "unavailable") {
          return Effect.fail(PlatformError.systemError({
            _tag: "Unknown",
            module: "test",
            method: "digest"
          }))
        }
        return Effect.succeed(reply)
      })
  })
  const layer = Layer.succeed(Crypto.Crypto, service)
  const decode = (input: unknown) => Schema.decodeUnknownEffect(Key)(input).pipe(Effect.provide(layer))
  return {
    calls,
    layer,
    decode,
    documents: () => calls.map((call) => new TextDecoder("utf-8", { fatal: true }).decode(call.bytes))
  }
}

export const documentOf = (input: unknown) => {
  const host = recorder()
  Effect.runSync(host.decode(input))
  return host.documents()[0]
}

export const stored = Schema.toType(Key)
export const sample = "0123456789abcdef".repeat(4)
export const wire = "key1_" + sample
