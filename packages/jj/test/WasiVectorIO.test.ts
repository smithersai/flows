import { expect, it } from "vitest"
import { withFile } from "./FileSession.ts"

const table = 1024
const result = 64
const base = 4096
const encoder = new TextEncoder()
// The write cases use single-byte characters so h.file() can check every
// byte, including NULs. The read cases split a four-byte character freely.
const source = encoder.encode("|a\0||b\n||xy|")

// Three disjoint two-byte slots with guards on both sides. The reference
// stream is a flat list of byte addresses in guest-requested order.
function* layouts() {
  const slots = [1, 5, 9]
  for (const first of slots) {
    for (const second of slots) {
      if (first === second) continue
      const third = slots.find((slot) => slot !== first && slot !== second)!
      for (let a = 0; a <= 2; a++) {
        for (let b = 0; b <= 2; b++) {
          for (let c = 0; c <= 2; c++) {
            yield [[first, a], [second, b], [third, c]] as const
          }
        }
      }
    }
  }
}

// Model one contiguous file transfer, independent of the iovec boundaries.
// A zero-byte write beyond EOF must leave the file at its original length.
const transfer = (reading: boolean, file: Uint8Array, addresses: number[], start: number) => {
  if (reading) {
    const memory = new Uint8Array(source.length).fill(0xCC)
    const data = file.slice(start, start + addresses.length)
    data.forEach((byte, i) => memory[addresses[i]!] = byte)
    return { count: data.length, memory }
  }
  const data = addresses.map((address) => source[address]!)
  const end = data.length === 0 ? 0 : start + data.length
  const updated = new Uint8Array(Math.max(file.length, end))
  updated.set(file)
  if (data.length > 0) updated.set(data, start)
  return { count: data.length, memory: source, text: String.fromCharCode(...updated) }
}

it.each(["fd_read", "fd_pread", "fd_write", "fd_pwrite"])(
  "%s follows guest vector order byte for byte",
  (op) =>
    withFile((h) => {
      const reading = op === "fd_read" || op === "fd_pread"
      const positioned = op === "fd_pread" || op === "fd_pwrite"
      const initial = reading ? "\0🙂" : "ABCDE"
      const bytes = encoder.encode(initial)
      h.seed("file", initial)
      const fd = h.open()
      const memory = new Uint8Array(h.memory.buffer, base, source.length)
      const view = h.view()
      let cases = 0
      for (const layout of layouts()) {
        layout.forEach(([slot, length], index) => {
          view.setUint32(table + index * 8, base + slot, true)
          view.setUint32(table + index * 8 + 4, length, true)
        })
        const addresses = layout.flatMap(([slot, length]) => Array.from({ length }, (_, i) => slot + i))
        for (let start = 0; start <= bytes.length + 1; start++) {
          if (!reading) h.seed("file", initial)
          const cursor = positioned ? 3 : start
          h.seek(fd, cursor)
          if (reading) memory.fill(0xCC)
          else memory.set(source)
          const expected = transfer(reading, bytes, addresses, start)

          view.setUint32(result, 0xFFFF_FFFF, true)
          if (positioned) h.ok(op, fd, table, layout.length, BigInt(start), result)
          else h.ok(op, fd, table, layout.length, result)
          const context = JSON.stringify({ layout, start })
          expect(h.u32(result), context).toBe(expected.count)
          expect(h.tell(fd), context).toBe(BigInt(positioned ? cursor : start + expected.count))
          expect(memory, context).toEqual(expected.memory)
          expect(h.file(), context).toBe(reading ? initial : expected.text)
          cases++
        }
      }
      expect(cases).toBe(6 * 27 * 7)
    })
)

it("gathers a split UTF-8 sequence across grown memory pages and the last guest byte", () =>
  withFile((h) => {
    const fd = h.open()
    const page = h.memory.buffer.byteLength
    h.memory.grow(1)
    const view = h.view()
    const end = h.memory.buffer.byteLength
    const fragments = [[end - 1, [0xF0]], [page - 1, [0x9F, 0x99]], [base, [0x82, 0, 33]]] as const
    fragments.forEach(([ptr, bytes], i) => {
      new Uint8Array(h.memory.buffer, ptr, bytes.length).set(bytes)
      view.setUint32(table + 8 * i, ptr, true)
      view.setUint32(table + 8 * i + 4, bytes.length, true)
    })
    h.ok("fd_write", fd, table, fragments.length, result)
    expect(h.u32(result)).toBe(6)
    expect(h.tell(fd)).toBe(6n)
    expect(h.file()).toBe("🙂\0!")
  }))
