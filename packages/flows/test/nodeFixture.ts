import { Crypto, Effect, FileSystem, Layer } from "effect"
import { createHash, webcrypto } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EngineStore, Kernel } from "../src/index.ts"
import * as NodeRuntime from "../src/NodeRuntime.ts"

const { Jj } = Kernel
const stubJj = Layer.succeed(
  Jj.Jj,
  Jj.make({
    snapshot: () => Effect.succeed({ changeId: "node-runtime-gate" as never }),
    restore: () => Effect.void,
    diff: () => Effect.succeed(""),
    workspaceAdd: () => Effect.void,
    workspaceForget: () => Effect.void,
    status: () => Effect.succeed("")
  })
)

/** SHA-256 and random bytes from Node's built-in crypto service. */
export const hostCrypto: Layer.Layer<Crypto.Crypto> = Layer.succeed(
  Crypto.Crypto,
  Crypto.make({
    randomBytes: (size) => webcrypto.getRandomValues(new Uint8Array(size)),
    digest: (algorithm, data) =>
      Effect.succeed(
        new Uint8Array(createHash(algorithm.replace("-", "").toLowerCase()).update(data).digest())
      )
  })
)

/** The composition itself only needs to create the configured database parent. */
const hostFileSystem: Layer.Layer<FileSystem.FileSystem> = Layer.succeed(
  FileSystem.FileSystem,
  FileSystem.makeNoop({
    makeDirectory: (path, options) =>
      Effect.sync(() => {
        mkdirSync(path, { recursive: options?.recursive })
      })
  })
)

/** The three services the composition leaves to the host program. */
export const host = Layer.mergeAll(hostCrypto, hostFileSystem, stubJj)

export const database = (task: { onTestFinished: (cleanup: () => void) => void }) => {
  const parent = mkdtempSync(join(tmpdir(), "flows-composition-"))
  task.onTestFinished(() => rmSync(parent, { recursive: true, force: true }))
  return join(parent, "local data", "runtime", "state.sqlite")
}

export const config = (filename: string, hostId = "desktop"): NodeRuntime.Options => ({
  filename,
  owner: { hostId },
  isAlive: () => Effect.succeed(false)
})

export const storage = (filename: string) => NodeRuntime.storage(filename).pipe(Layer.provide(host))
export const boundary = EngineStore.StepBoundary.layer
export const sandbox = EngineStore.WorkspaceSandbox.layerFileSystem()
