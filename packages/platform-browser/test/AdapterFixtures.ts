import { Effect, Stream } from "effect"
import * as Files from "../src/BrowserFileSystem/index.ts"

export const encode = (text: string) => new TextEncoder().encode(text)
export const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
export const stats = (patch: Partial<Files.ZenFsStatsLike> = {}): Files.ZenFsStatsLike => ({
  size: 3,
  mode: 0o644,
  mtimeMs: 1,
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
  ...patch
})
const unexpected = async (): Promise<never> => {
  throw new Error("unexpected backend call")
}
export const backend = (patch: Partial<Files.ZenFsPromisesLike> = {}): Files.ZenFsPromisesLike => ({
  open: unexpected,
  readFile: unexpected,
  writeFile: unexpected,
  mkdir: unexpected,
  readdir: unexpected,
  stat: unexpected,
  rm: unexpected,
  ...patch
})
export const files = (patch: Partial<Files.ZenFsPromisesLike>) => Files.make(backend(patch))
export const problem = (code: string) => Object.assign(new Error("backend " + code), { code })

export function source(data: Uint8Array, maxRead = Infinity) {
  const opens: Array<[string, string]> = []
  const reads: Array<{ handle: number; position: number; length: number; capacity: number; offset: number }> = []
  const closes: number[] = []
  const fs = files({
    open: async (path, flag) => {
      const handle = opens.push([path, flag])
      return {
        read: async (buffer, offset, length, position) => {
          reads.push({ handle, position, length, capacity: buffer.length, offset })
          const bytes = data.subarray(position, position + Math.min(length, maxRead))
          buffer.set(bytes, offset)
          return { bytesRead: bytes.length }
        },
        close: async () => {
          closes.push(handle)
        }
      }
    }
  })
  return { fs, opens, reads, closes }
}
export const bytes = (chunks: ReadonlyArray<Uint8Array>) => Uint8Array.from(chunks.flatMap((x) => [...x]))
export const collect = <E>(stream: Stream.Stream<Uint8Array, E>) => stream.pipe(Stream.runCollect, Effect.map(bytes))
