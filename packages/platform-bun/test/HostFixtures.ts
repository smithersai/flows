import { Effect, FileSystem, Path, type Scope } from "effect"
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient"
import { HttpClient } from "effect/unstable/http/HttpClient"
import * as Request from "effect/unstable/http/HttpClientRequest"
import { BunHost } from "../src/index.ts"

export const host = <A, E>(body: Effect.Effect<A, E, BunHost.BunHost | Scope.Scope>) =>
  body.pipe(Effect.provide(BunHost.layer), Effect.scoped)

export const workspace = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "bun-host-" })
  return { fs, path, root, file: (...parts: string[]) => path.join(root, ...parts) }
})

// The fixture scheme cannot reach a server, even if the Fetch override is lost.
export const url = "fixture://reports.local/data"
export const get = Request.get(url)
export interface Call {
  url: URL
  headers: Headers
  init: RequestInit
}
export const transport = (respond: (call: Call) => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    const call = { url: new URL(String(input)), headers: new Headers(init.headers), init }
    calls.push(call)
    return respond(call)
  }
  return { calls, fetch }
}
export const send = (request: Request.HttpClientRequest, fetch: typeof globalThis.fetch) =>
  Effect.flatMap(HttpClient, (client) => client.execute(request)).pipe(
    Effect.provideService(FetchHttpClient.Fetch, fetch)
  )
export const exchange = (
  request = get,
  respond: (call: Call) => Response | Promise<Response> = () => new Response("ok")
) =>
  Effect.gen(function*() {
    const { calls, fetch } = transport(respond)
    const response = yield* send(request, fetch)
    return { calls, call: calls[0]!, response }
  })
export const payload = (call: Call) => new Response(call.init.body).text()
