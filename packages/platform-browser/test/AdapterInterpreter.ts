import { Effect, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import type { JustBashLike } from "../src/BrowserChildProcessSpawner/index.ts"
import type { ZenFsPromisesLike } from "../src/BrowserFileSystem/index.ts"
import * as BrowserServices from "../src/BrowserServices.ts"
import { backend } from "./AdapterFixtures.ts"

// This interpreter only returns buffered text. No system command runs.
export const output = (stdout = "out", stderr = "err", exitCode = 0) => ({ stdout, stderr, exitCode })
export const request = (options: ChildProcess.CommandOptions = {}) => ChildProcess.make("render", [], options)
export const interpreter = (run: JustBashLike["run"] = async () => output(), fs: ZenFsPromisesLike = backend({})) =>
  Effect.service(ChildProcessSpawner).pipe(Effect.provide(BrowserServices.layer({ bash: { run }, fs })))
export const capture = (options: ChildProcess.CommandOptions = {}, result = output()) =>
  Effect.gen(function*() {
    const spawner = yield* interpreter(async () => result)
    const handle = yield* spawner.spawn(request(options))
    return {
      stdout: yield* Stream.runCollect(handle.stdout),
      stderr: yield* Stream.runCollect(handle.stderr),
      all: yield* Stream.runCollect(handle.all),
      code: yield* handle.exitCode
    }
  }).pipe(Effect.scoped)
