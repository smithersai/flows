import { expect, it } from "@effect/vitest"
import { Jj, layerNoop, makeNoop } from "@smthrs/jj"
import { HostServiceIds, HostServiceTags } from "@smthrs/kernel/HostServices"
import * as KernelPath from "@smthrs/kernel/Path"
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect"
import { HttpClient } from "effect/unstable/http/HttpClient"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { BunFileSystem, BunHost } from "../src/index.ts"
import { exchange, host, workspace } from "./HostFixtures.ts"

// Layer.build adds bookkeeping even for an empty layer. Compare only services added by the layer under test.
const exportedKeys = <A>(context: Context.Context<A>) =>
  Effect.gen(function*() {
    const empty = yield* Layer.build(Layer.empty)
    return [...context.mapUnsafe.keys()].filter((key) => !empty.mapUnsafe.has(key)).sort()
  })

it("each kernel tag selects the stable implementation for its own planner slot", () => {
  expect(HostServiceTags).toEqual([FileSystem.FileSystem, Path.Path, ChildProcessSpawner, Jj, HttpClient])
  expect(HostServiceIds.map((id) => BunHost.implementationIds[id])).toEqual([
    "@smthrs/platform-bun/BunFileSystem",
    "effect/Path",
    "@effect/platform-bun/BunChildProcessSpawner",
    "@smthrs/jj/bun/BunJj",
    "@effect/platform-bun/BunHttpClient"
  ])
  expect(Object.keys(BunHost.implementationIds).sort()).toEqual([...HostServiceIds].sort())
})

it.effect("the constructed layer exports only the five declared ports", () =>
  Effect.scoped(Effect.gen(function*() {
    const context = yield* Layer.build(BunHost.layer)
    expect(yield* exportedKeys(context)).toEqual(HostServiceTags.map((tag) => tag.key).sort())
  })))
it.effect("the selective filesystem layer supplies no other host capabilities", () =>
  Effect.scoped(Effect.gen(function*() {
    const context = yield* Layer.build(BunFileSystem.layer)
    expect(yield* exportedKeys(context)).toEqual([FileSystem.FileSystem.key])
  })))
it.effect("the exported spawner layer composes with just the filesystem and lexical path services", () =>
  Effect.scoped(Effect.gen(function*() {
    const standalone = BunHost.BunChildProcessSpawner.layer.pipe(
      Layer.provide(Layer.mergeAll(BunFileSystem.layer, Path.layer))
    )
    const context = yield* Layer.build(standalone)
    expect(yield* exportedKeys(context)).toEqual([ChildProcessSpawner.key])
    expect(Context.get(context, ChildProcessSpawner).spawn).toBeTypeOf("function")
  })))
it.effect("kernel path composition reuses the host's lexical resolver", () =>
  host(Effect.gen(function*() {
    const underlying = yield* Path.Path
    const consumer = yield* Effect.provide(KernelPath.Path, KernelPath.layer)
    expect(consumer).toBe(underlying)
  })))
it.effect("a downstream layer can consume the aggregate and expose only its own derived service", () =>
  Effect.scoped(Effect.gen(function*() {
    const Reports = Context.Service<string>("test/Reports")
    const reports = Layer.effect(
      Reports,
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = yield* fs.makeTempDirectoryScoped({ prefix: "bun-reports-" })
        return path.join(folder, "index.json")
      })
    ).pipe(Layer.provide(BunHost.layer))
    const context = yield* Layer.build(reports)
    expect(Context.get(context, Reports)).toMatch(/bun-reports-[^/]+\/index\.json$/)
    expect(yield* exportedKeys(context)).toEqual([Reports.key])
  })))
it.effect("a Jj override can use the ordinary tag without hiding the other aggregate services", () =>
  host(Effect.gen(function*() {
    const base = yield* Jj
    const fs = yield* FileSystem.FileSystem
    const status = yield* Effect.gen(function*() {
      expect(yield* FileSystem.FileSystem).toBe(fs)
      return yield* (yield* Jj).status()
    }).pipe(Effect.provide(layerNoop({ status: () => Effect.succeed("clean") })))
    expect(status).toBe("clean")
    expect(yield* Jj).toBe(base)
  })))
it.effect("an outer application Jj service is restored when a nested host finishes", () =>
  Effect.gen(function*() {
    const outer = makeNoop({})
    yield* Effect.gen(function*() {
      expect(yield* host(Effect.service(Jj))).not.toBe(outer)
      expect(yield* Jj).toBe(outer)
    }).pipe(Effect.provideService(Jj, outer))
  }))
it.effect("parallel consumers of one provision share all five live service instances", () =>
  host(Effect.gen(function*() {
    const read = Effect.all([FileSystem.FileSystem, Path.Path, ChildProcessSpawner, Jj, HttpClient] as const)
    const [left, right] = yield* Effect.all([read, read], { concurrency: 2 })
    left.forEach((service, i) => expect(service).toBe(right[i]))
  })))
it.effect("a failing inner override releases its temporary Jj binding", () =>
  host(Effect.gen(function*() {
    const original = yield* Jj
    const status = Effect.flatMap(Jj, (jj) => jj.status()).pipe(Effect.provide(layerNoop({})))
    expect(yield* Effect.flip(status)).toMatchObject({ code: "not_installed" })
    expect(yield* Jj).toBe(original)
  })))
it.effect("siblings can independently substitute version-control results", () =>
  host(Effect.gen(function*() {
    const states = yield* Effect.forEach(["editing", "ready"], (state) =>
      Effect.flatMap(Jj, (jj) =>
        jj.status()).pipe(Effect.provideService(
          Jj,
          makeNoop({ status: () => Effect.succeed(state) })
        )), { concurrency: 2 })
    expect(states).toEqual(["editing", "ready"])
  })))
it.effect("a scoped host does not publish its HttpClient to its caller", () =>
  Effect.gen(function*() {
    const before = yield* Effect.serviceOption(HttpClient)
    expect((yield* host(exchange())).response.status).toBe(200)
    const after = yield* Effect.serviceOption(HttpClient)
    expect(Option.isNone(before)).toBe(true)
    expect(Option.isNone(after)).toBe(true)
  }))
it.effect("a standalone filesystem can read an aggregate-created document while its scope is open", () =>
  host(Effect.gen(function*() {
    const { fs, file } = yield* workspace
    yield* fs.writeFileString(file("title"), "standalone")
    const read = Effect.flatMap(FileSystem.FileSystem, (other) => other.readFileString(file("title")))
    expect(yield* Effect.provide(read, BunHost.BunFileSystem.layer)).toBe("standalone")
  })))
it.effect("independent host scopes finalize their workspaces independently", () =>
  host(Effect.gen(function*() {
    const { fs, root } = yield* workspace
    const closed = yield* host(Effect.map(workspace, (w) => w.root))
    expect(yield* fs.exists(closed)).toBe(false)
    expect(yield* fs.exists(root)).toBe(true)
  })))
it.effect("a failed consumer still releases the host workspace", () =>
  host(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Effect.flip(host(Effect.flatMap(workspace, (w) => Effect.fail(w.root))))
    expect(yield* fs.exists(String(path))).toBe(false)
    expect(typeof path).toBe("string")
  })))
