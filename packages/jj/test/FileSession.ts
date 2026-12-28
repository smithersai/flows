import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Errno, make } from "../src/browser/WasiPreview1.ts"
import { rootedSyncFs } from "./RootedSyncFs.ts"

// A fresh temporary mount and guest memory for one synchronous scenario.
// Track native handles separately so a failed assertion also cleans up after renumber.
export const session = () => {
  const root = fs.mkdtempSync(join(tmpdir(), "flows-jj-files-"))
  const host = rootedSyncFs(root)
  const handles = new Set<number>()
  const output: string[] = []
  const wasi = make({
    fs: {
      ...host,
      openSync: (path, flags, mode) => {
        const fd = host.openSync(path, flags, mode)
        handles.add(fd)
        return fd
      },
      closeSync: (fd) => {
        host.closeSync(fd)
        handles.delete(fd)
      }
    },
    onStdout: (value) => output.push(value)
  })
  const memory = new WebAssembly.Memory({ initial: 1 })
  wasi.initialize(memory)
  const view = () => new DataView(memory.buffer)
  const put = (offset: number, text: string) => {
    const value = new TextEncoder().encode(text)
    new Uint8Array(memory.buffer, offset, value.length).set(value)
    return value.length
  }
  const u32 = (offset = 0) => view().getUint32(offset, true)
  const u64 = (offset = 0) => view().getBigUint64(offset, true)
  const data = (offset: number, size: number) => new Uint8Array(memory.buffer, offset, size).slice()
  const call = (operation: string, ...args: (number | bigint)[]) => wasi.imports[operation]!(...args)
  const ok = (operation: string, ...args: (number | bigint)[]) => {
    const result = call(operation, ...args)
    if (result !== Errno.success) throw new Error(operation + " returned " + result)
  }
  const open = (name = "file", flags = 0, base = 3, rights = 66n, fdFlags = 0) => {
    ok("path_open", base, 1, 128, put(128, name), flags, rights, 0n, fdFlags, 0)
    return u32()
  }
  const dir = (name: string) => open(name, 2, 3, 2n)
  const seek = (fd: number, offset: number | bigint, whence = 0) => {
    ok("fd_seek", fd, BigInt(offset), whence, 0)
    return u64()
  }
  const tell = (fd: number) => {
    ok("fd_tell", fd, 0)
    return u64()
  }
  const vectors = (sizes: number[]) => {
    let at = 4096
    sizes.forEach((size, index) => {
      view().setUint32(1024 + index * 8, at, true)
      view().setUint32(1028 + index * 8, size, true)
      at += size
    })
  }
  const read = (fd: number, sizes: number[], at?: number) => {
    vectors(sizes)
    if (at === undefined) ok("fd_read", fd, 1024, sizes.length, 0)
    else ok("fd_pread", fd, 1024, sizes.length, BigInt(at), 0)
    return new TextDecoder().decode(data(4096, u32()))
  }
  const write = (fd: number, parts: string[], at?: number) => {
    let cursor = 4096
    vectors(parts.map((part) => {
      const length = put(cursor, part)
      cursor += length
      return length
    }))
    if (at === undefined) ok("fd_write", fd, 1024, parts.length, 0)
    else ok("fd_pwrite", fd, 1024, parts.length, BigInt(at), 0)
    return u32()
  }
  const seed = (name: string, text: string) => fs.writeFileSync(join(root, name), text)
  const file = (name = "file") => fs.readFileSync(join(root, name), "utf8")
  seed("file", "abcdef")
  const dispose = () => {
    for (const fd of handles) host.closeSync(fd)
    fs.rmSync(root, { recursive: true, force: true })
  }
  return {
    call,
    ok,
    open,
    dir,
    read,
    write,
    seek,
    tell,
    u32,
    u64,
    view,
    put,
    data,
    vectors,
    memory,
    output,
    seed,
    file,
    dispose
  }
}

export const withFile = (body: (host: ReturnType<typeof session>) => void) => {
  const h = session()
  try {
    body(h)
  } finally {
    h.dispose()
  }
}
