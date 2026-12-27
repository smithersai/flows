import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import type * as Crypto from "effect/Crypto"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as HttpClient from "effect/unstable/http/HttpClient"
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse"
import { ArtifactStore, ArtifactSweep, RemoteArtifacts } from "../src/index.ts"
import { text, withCrypto } from "./Crypto.ts"

interface Call {
  readonly method: string
  readonly url: string
  readonly body: Uint8Array
  readonly headers: Readonly<Record<string, string>>
}

// All four protocol operations terminate here. No sockets or fetch client.
export const cache = (
  respond?: (call: Call) => Response | undefined,
  options: Partial<RemoteArtifacts.Options> = {}
) => {
  const calls: Call[] = []
  const objects = new Map<string, Uint8Array>()
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? request.body.body.slice() : new Uint8Array()
      const call = { method: request.method, url: url.toString(), headers: { ...request.headers }, body }
      calls.push(call)
      const reply = () => {
        const key = decodeURIComponent(url.pathname.split("/").at(-1)!)
        switch (call.method) {
          case "PUT":
            objects.set(key, body.slice())
            return new Response(null, { status: 201 })
          case "POST": {
            const { digests } = JSON.parse(text(body)!) as { digests: string[] }
            return Response.json({ missing: digests.filter((digest) => !objects.has(digest)) })
          }
          case "HEAD":
            return new Response(null, { status: objects.has(key) ? 204 : 404 })
          case "GET": {
            const found = objects.get(key)
            return found === undefined ? new Response(null, { status: 404 }) : new Response(Uint8Array.from(found))
          }
          default:
            throw new Error("unexpected operation " + call.method)
        }
      }
      return HttpClientResponse.fromWeb(request, respond?.(call) ?? reply())
    })
  )
  const store = RemoteArtifacts.make({ endpoint: "https://artifacts.invalid/workspace///", ...options }).pipe(
    Effect.provide(Layer.succeed(HttpClient.HttpClient)(client))
  )
  return { store, calls, objects, methods: () => calls.map((call) => call.method) }
}

export interface Host {
  readonly fs: FileSystem.FileSystem
  readonly directory: string
  readonly store: ArtifactStore.Service
  readonly sweep: ArtifactSweep.Service
  readonly path: (digest: string) => string
}

export const inDirectory = <E>(body: (host: Host) => Effect.Effect<void, E, Crypto.Crypto>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "flows-blobs-" })
    const store = ArtifactStore.makeFileSystem(fs, { directory, durability: "best-effort" })
    const sweep = ArtifactSweep.makeFileSystem(fs, { directory })
    const path = (digest: string) => directory + "/" + digest.slice(0, 2) + "/" + digest
    yield* withCrypto(body({ fs, directory, store, sweep, path }))
  }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
