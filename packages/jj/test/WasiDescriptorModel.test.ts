import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { Errno, make } from "../src/browser/WasiPreview1.ts"
import { withFile } from "./FileSession.ts"
import { rootedSyncFs } from "./RootedSyncFs.ts"

// Each step is one of nine moves (including self-moves) or three closes.
// Three steps suffice to swap two files via the initially vacant slot.
const slots = [0, 1, 2]
const actions = slots.flatMap((from) => [...slots, null].map((to) => ({ from, to })))

function* schedules() {
  for (const a of actions) {
    for (const b of actions) {
      for (const c of actions) yield [a, b, c]
    }
  }
}

it("renumber and close preserve guest ownership and release exactly the displaced native handles", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "flows-jj-ownership-"))
  const host = rootedSyncFs(root)
  const live = new Map<number, string>()
  const tracked = {
    ...host,
    openSync(path: string, flags: string) {
      const fd = host.openSync(path, flags)
      live.set(fd, path)
      return fd
    },
    closeSync(fd: number) {
      host.closeSync(fd)
      live.delete(fd)
    }
  }
  try {
    const names = ["/a", "/b"]
    const paths = names.map((name) => new TextEncoder().encode(name))
    // File sizes identify the two originals through fd_filestat_get.
    fs.writeFileSync(join(root, "a"), "A")
    fs.writeFileSync(join(root, "b"), "BB")
    const memory = new WebAssembly.Memory({ initial: 1 })
    const view = new DataView(memory.buffer)
    let cases = 0
    for (const schedule of schedules()) {
      const wasi = make({ fs: tracked })
      wasi.initialize(memory)
      const sys = wasi.imports
      const fds = paths.map((bytes) => {
        new Uint8Array(memory.buffer, 128, bytes.length).set(bytes)
        expect(sys.path_open!(3, 1, 128, bytes.length, 0, 2n, 0n, 0, 0)).toBe(Errno.success)
        return view.getUint32(0, true)
      })
      fds.push(80)

      // Track each original file's location independently of the guest table.
      // null means its handle must already have been closed on the host.
      let locations: Array<number | null> = [0, 1]
      for (const [step, { from, to }] of schedule.entries()) {
        const context = JSON.stringify(schedule.slice(0, step + 1))
        const valid = locations.includes(from)
        const errno = to === null
          ? sys.fd_close!(fds[from]!)
          : sys.fd_renumber!(fds[from]!, fds[to]!)
        expect(errno, context).toBe(valid ? Errno.success : Errno.badf)
        if (valid) locations = locations.map((slot) => slot === from ? to : slot === to ? null : slot)

        expect([...live.values()], context).toEqual(names.filter((_, i) => locations[i] !== null))
        for (const slot of slots) {
          const file = locations.indexOf(slot)
          const status = sys.fd_filestat_get!(fds[slot]!, 0)
          expect(status, context).toBe(file < 0 ? Errno.badf : Errno.success)
          if (file >= 0) expect(view.getBigUint64(32, true), context).toBe(BigInt(file + 1))
        }
      }
      for (const slot of locations) {
        if (slot !== null) expect(sys.fd_close!(fds[slot]!)).toBe(Errno.success)
      }
      expect(live.size).toBe(0)
      cases++
    }
    expect(cases).toBe(12 ** 3)
  } finally {
    for (const fd of live.keys()) host.closeSync(fd)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it("swapping two opens through a spare slot carries each cursor and append mode with its handle", () =>
  withFile((h) => {
    const first = h.open(), second = h.open()
    h.seek(first, 1)
    h.seek(second, 4)
    h.ok("fd_fdstat_set_flags", first, 1)
    h.ok("fd_renumber", first, 80)
    h.ok("fd_renumber", second, first)
    h.ok("fd_renumber", 80, second)
    expect(h.tell(first)).toBe(4n)
    expect(h.tell(second)).toBe(1n)
    h.write(first, ["X"])
    h.write(second, ["Y"])
    expect(h.file()).toBe("abcdXfY")
    expect(h.tell(first)).toBe(5n)
    expect(h.tell(second)).toBe(7n)
    expect(h.call("fd_tell", 80, 0)).toBe(Errno.badf)
  }))

it("a descriptor crossing the i32 sign boundary keeps its identity on subsequent guest calls", () =>
  withFile((h) => {
    // WASI descriptors are u32, but a wasm i32 argument reaches JavaScript signed.
    const high = 0x8000_0000
    const fd = h.open()
    h.seek(fd, 2)
    h.ok("fd_renumber", fd, high | 0)
    const next = h.open()
    expect(next).not.toBe(high)
    expect(h.read(next | 0, [1])).toBe("a")
    expect(h.read(high | 0, [1])).toBe("c")
    expect(h.tell(high)).toBe(3n)
    h.ok("fd_close", high | 0)
    expect(h.call("fd_tell", high, 0)).toBe(Errno.badf)
    expect(h.read(next | 0, [1])).toBe("b")
  }))

for (const flags of [8, 9]) { // TRUNC with and without CREAT
  for (const rights of [64n, 66n]) { // write-only and read-write
    it(`truncates at open and appends at write with oflags=${flags}, rights=${rights}`, () =>
      withFile((h) => {
        const fd = h.open("file", flags, 3, rights, 1)
        expect(h.file()).toBe("")
        expect(h.tell(fd)).toBe(0n)
        const other = h.open()
        expect(h.write(other, ["XY"])).toBe(2)
        expect(h.write(fd, ["Z"])).toBe(1)
        expect(h.file()).toBe("XYZ")
        expect(h.tell(fd)).toBe(3n)
        expect(h.tell(other)).toBe(2n)
      }))
  }
}
