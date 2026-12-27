import { Effect } from "effect"
import * as HttpClient from "effect/unstable/http/HttpClient"
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse"
import * as Remote from "../src/RemoteCacheStore.ts"

export interface Request {
  readonly method: string
  readonly url: URL
  readonly contentType: string | undefined
  readonly body: string
}

// Requests end here. No socket or fetch implementation is involved.
export function offline(reply: (request: Request) => Response) {
  const calls: Request[] = []
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const call = {
        method: request.method,
        url: new URL(url.toString()),
        contentType: request.headers["content-type"],
        body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
      }
      calls.push(call)
      return HttpClientResponse.fromWeb(request, reply(call))
    })
  )
  const store = Remote.make({ endpoint: "https://cache.invalid/artifacts/v2///" }).pipe(
    Effect.provideService(HttpClient.HttpClient, client)
  )
  return { calls, store }
}
