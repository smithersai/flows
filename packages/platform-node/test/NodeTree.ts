import * as Kernel from "@smthrs/kernel/FileSystem"
import * as Grants from "@smthrs/kernel/GrantStore"
import * as Workspace from "@smthrs/kernel/Workspace"
import { Effect, FileSystem, Layer, Path } from "effect"
import * as native from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as Atomic from "../src/AtomicFileSystem.ts"
import { NodeHost } from "../src/index.ts"

export interface Tree {
  readonly fs: FileSystem.FileSystem
  readonly root: string
  readonly file: string
  readonly at: (name: string) => string
  readonly seed: (name: string, data?: string | Uint8Array) => string
}

export const guarded = (root: string, host: Layer.Layer<FileSystem.FileSystem> = Atomic.layer) =>
  Kernel.layer.pipe(
    Layer.provide(host),
    Layer.provide(Path.layer),
    Layer.provide(Workspace.layer(root)),
    Layer.provide(Grants.layerNoop)
  )

// Use native setup and observations independently of the operations under test.
export const temporary = Effect.acquireRelease(
  Effect.sync(() => native.mkdtempSync(join(tmpdir(), "flows-node-tree-"))),
  (root) => Effect.sync(() => native.rmSync(root, { recursive: true, force: true }))
)

export const tree = <A, E>(
  body: (t: Tree) => Effect.Effect<A, E>,
  host: Layer.Layer<FileSystem.FileSystem> = Atomic.layer
) =>
  Effect.scoped(Effect.gen(function*() {
    const root = yield* temporary
    const at = (name: string) => join(root, name)
    const seed = (name: string, data: string | Uint8Array = "") => {
      const path = at(name)
      native.mkdirSync(dirname(path), { recursive: true })
      native.writeFileSync(path, data)
      return path
    }
    return yield* Effect.flatMap(FileSystem.FileSystem, (fs) => body({ root, at, seed, fs, file: at("data") })).pipe(
      Effect.provide(guarded(root, host))
    )
  }))

interface HostTree extends Tree {
  readonly raw: FileSystem.FileSystem
  readonly path: Path.Path
}

export const hostTree = <A, E>(body: (host: HostTree) => Effect.Effect<A, E>) =>
  Effect.gen(function*() {
    const raw = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // Install the kernel over this exact NodeHost service instance.
    return yield* tree((t) => body({ ...t, raw, path }), Layer.succeed(FileSystem.FileSystem)(raw))
  }).pipe(Effect.provide(NodeHost.layer))
