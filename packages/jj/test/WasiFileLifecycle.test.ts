import { expect, it } from "vitest"
import { Errno as E } from "../src/browser/WasiPreview1.ts"
import { withFile } from "./FileSession.ts"
it("two opens of one file maintain independent cursors", () =>
  withFile((h) => {
    const x = h.open(), y = h.open()
    expect(h.read(x, [2])).toBe("ab")
    expect(h.read(y, [3])).toBe("abc")
    expect(h.read(x, [2])).toBe("cd")
  }))

it("a second open observes a write without moving the reader", () =>
  withFile((h) => {
    const x = h.open(), y = h.open()
    h.seek(x, 1)
    h.write(y, ["XY"])
    expect(h.read(x, [3])).toBe("Ycd")
    expect(h.tell(y)).toBe(2n)
  }))

it("a reader at EOF notices a later extension", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 0, 2)
    expect(h.read(fd, [3])).toBe("")
    h.write(h.open(), ["!"], 6)
    expect(h.read(fd, [3])).toBe("!")
  }))

it("a failed relative seek preserves the previous position", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 3)
    expect(h.call("fd_seek", fd, -4n, 1, 0)).toBe(E.inval)
    expect(h.read(fd, [1])).toBe("d")
  }))

it("large logical offsets are reported without rounding to Number", () =>
  withFile((h) => {
    const fd = h.open()
    const at = 2n ** 54n + 5n
    h.seek(fd, at)
    expect(h.tell(fd)).toBe(at)
    expect(h.seek(fd, -3, 1)).toBe(at - 3n)
  }))

it("reading beyond the end leaves the logical offset beyond the end", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 10)
    expect(h.read(fd, [4])).toBe("")
    expect(h.tell(fd)).toBe(10n)
  }))

it("writing beyond EOF extends with zero-filled bytes", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 8)
    h.write(fd, ["z"])
    expect(h.file()).toBe("abcdef\0\0z")
    expect(h.tell(fd)).toBe(9n)
  }))

it("a zero-vector write returns zero without extending a sparse seek", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 15)
    expect(h.write(fd, [])).toBe(0)
    expect(h.file()).toBe("abcdef")
    expect(h.tell(fd)).toBe(15n)
  }))

it("a read skips empty vectors even between useful destinations", () =>
  withFile((h) => {
    const fd = h.open()
    expect(h.read(fd, [0, 1, 0, 2, 0])).toBe("abc")
    expect(h.tell(fd)).toBe(3n)
  }))

it("a short positional read leaves the unused destination unchanged", () =>
  withFile((h) => {
    const fd = h.open()
    h.put(4096, "......")
    expect(h.read(fd, [2, 4], 3)).toBe("def")
    expect(new TextDecoder().decode(h.data(4096, 6))).toBe("def...")
    expect(h.tell(fd)).toBe(0n)
  }))

it("a multi-vector positional write concatenates bytes at the explicit position", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 4)
    expect(h.write(fd, ["x", "", "yz"], 1)).toBe(3)
    expect(h.file()).toBe("axyzef")
    expect(h.read(fd, [2])).toBe("ef")
  }))

it("successive read and write operations share the same logical position", () =>
  withFile((h) => {
    const fd = h.open()
    expect(h.read(fd, [2])).toBe("ab")
    h.write(fd, ["X"])
    expect(h.read(fd, [2])).toBe("de")
    expect(h.file()).toBe("abXdef")
  }))

it("a multibyte write advances by bytes rather than text length", () =>
  withFile((h) => {
    const fd = h.open()
    expect(h.write(fd, ["🙂", "é"])).toBe(6)
    expect(h.file()).toBe("🙂é")
    expect(h.tell(fd)).toBe(6n)
  }))

it("memory growth does not invalidate an open reader's destination or cursor", () =>
  withFile((h) => {
    const fd = h.open()
    h.read(fd, [1])
    h.memory.grow(1)
    expect(h.read(fd, [3])).toBe("bcd")
    expect(h.tell(fd)).toBe(4n)
  }))

it("a split UTF-8 character is decoded once at the stdout boundary", () =>
  withFile((h) => {
    h.put(4096, "🙂")
    h.vectors([1, 0, 3])
    h.ok("fd_write", 1, 1024, 3, 0)
    expect(h.output).toEqual(["🙂"])
    expect(h.u32()).toBe(4)
  }))

it("a file shortened by a peer does not rewind an existing descriptor", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 5)
    h.ok("fd_filestat_set_size", h.open(), 2n)
    expect(h.read(fd, [1])).toBe("")
    expect(h.tell(fd)).toBe(5n)
    expect(h.seek(fd, 0, 2)).toBe(2n)
  }))

it("growing an open file exposes zero bytes through its existing end cursor", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 0, 2)
    h.ok("fd_filestat_set_size", fd, 9n)
    expect(h.read(fd, [4])).toBe("\0\0\0")
    expect(h.tell(fd)).toBe(9n)
  }))

it("a flagged append follows the newest size after another descriptor truncates", () =>
  withFile((h) => {
    const fd = h.open()
    h.ok("fd_fdstat_set_flags", fd, 1)
    h.ok("fd_filestat_set_size", h.open(), 2n)
    h.write(fd, ["X", "Y"])
    expect(h.file()).toBe("abXY")
    expect(h.tell(fd)).toBe(4n)
  }))

it("clearing append restores ordinary positioned writes on a plain handle", () =>
  withFile((h) => {
    const fd = h.open()
    h.ok("fd_fdstat_set_flags", fd, 1)
    h.write(fd, ["g"])
    h.ok("fd_fdstat_set_flags", fd, 0)
    h.seek(fd, 1)
    h.write(fd, ["X"])
    expect(h.file()).toBe("aXcdefg")
  }))

it("append flags belong to one opening, not the file", () =>
  withFile((h) => {
    const x = h.open(), y = h.open()
    h.ok("fd_fdstat_set_flags", x, 1)
    h.ok("fd_fdstat_get", x, 0)
    expect(h.view().getUint16(2, true)).toBe(1)
    h.ok("fd_fdstat_get", y, 0)
    expect(h.view().getUint16(2, true)).toBe(0)
    h.write(y, ["Y"])
    h.write(x, ["X"])
    expect(h.file()).toBe("YbcdefX")
  }))

it("renumber preserves the cursor and makes the original descriptor unavailable", () =>
  withFile((h) => {
    const fd = h.open()
    h.read(fd, [3])
    h.ok("fd_renumber", fd, 80)
    expect(h.call("fd_tell", fd, 0)).toBe(E.badf)
    expect(h.read(80, [2])).toBe("de")
  }))

it("renumber carries a dynamically acquired append flag", () =>
  withFile((h) => {
    const fd = h.open()
    h.ok("fd_fdstat_set_flags", fd, 1)
    h.ok("fd_renumber", fd, 70)
    h.write(70, ["!"])
    expect(h.file()).toBe("abcdef!")
  }))

it("a failed renumber leaves an occupied target open at the same position", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 2)
    expect(h.call("fd_renumber", 90, fd)).toBe(E.badf)
    expect(h.read(fd, [2])).toBe("cd")
  }))

it("renumber can move a live handle into a previously closed slot", () =>
  withFile((h) => {
    const first = h.open(), second = h.open()
    h.ok("fd_close", first)
    h.seek(second, 3)
    h.ok("fd_renumber", second, first)
    expect(h.read(first, [2])).toBe("de")
    expect(h.call("fd_close", second)).toBe(E.badf)
  }))

it("moving a directory handle preserves its relative lookup base", () =>
  withFile((h) => {
    h.ok("path_create_directory", 3, 128, h.put(128, "docs"))
    const fd = h.dir("docs")
    h.ok("fd_renumber", fd, 25)
    h.write(h.open("new", 1, 25), ["hello"])
    expect(h.file("docs/new")).toBe("hello")
  }))

it("closing a directory does not close its open children", () =>
  withFile((h) => {
    h.ok("path_create_directory", 3, 128, h.put(128, "docs"))
    const parent = h.dir("docs")
    const child = h.open("new", 1, parent)
    h.ok("fd_close", parent)
    h.write(child, ["v"])
    expect(h.file("docs/new")).toBe("v")
  }))

it("closing a file twice cannot affect a subsequent open", () =>
  withFile((h) => {
    const closed = h.open()
    h.ok("fd_close", closed)
    const active = h.open()
    expect(h.call("fd_close", closed)).toBe(E.badf)
    expect(h.read(active, [2])).toBe("ab")
  }))

it("a temporary file can replace a published file while a reader retains the old version", () =>
  withFile((h) => {
    const prior = h.open()
    const temp = h.open("temp", 1)
    h.write(temp, ["new"])
    h.ok("path_rename", 3, 128, h.put(128, "temp"), 3, 256, h.put(256, "file"))
    expect(h.read(prior, [6])).toBe("abcdef")
    expect(h.read(h.open(), [6])).toBe("new")
  }))

it("an unlinked open file remains readable after its pathname is reused", () =>
  withFile((h) => {
    const old = h.open()
    h.ok("path_unlink_file", 3, 128, h.put(128, "file"))
    h.seed("file", "other")
    expect(h.read(old, [6])).toBe("abcdef")
    expect(h.read(h.open(), [6])).toBe("other")
  }))

it("the new name after a cross-directory rename resolves against its own dirfd", () =>
  withFile((h) => {
    for (const name of ["one", "two"]) h.ok("path_create_directory", 3, 128, h.put(128, name))
    const from = h.dir("one"), to = h.dir("two")
    h.write(h.open("x", 1, from), ["v"])
    h.ok("path_rename", from, 128, h.put(128, "x"), to, 256, h.put(256, "y"))
    expect(h.read(h.open("y", 0, to), [1])).toBe("v")
    h.ok("fd_readdir", from, 4096, 256, 0n, 0)
    expect(h.u32()).toBe(0)
  }))

it("a failed rename does not replace an existing destination", () =>
  withFile((h) => {
    expect(h.call("path_rename", 3, 128, h.put(128, "absent"), 3, 256, h.put(256, "file"))).toBe(E.noent)
    expect(h.file()).toBe("abcdef")
  }))

it("a failed exclusive create leaves bytes and the next open usable", () =>
  withFile((h) => {
    expect(h.call("path_open", 3, 1, 128, h.put(128, "file"), 13, 66n, 0n, 0, 0)).toBe(E.exist)
    expect(h.read(h.open(), [6])).toBe("abcdef")
  }))

it("a failed directory-only open cannot create a missing regular file", () =>
  withFile((h) => {
    const n = h.put(128, "missing")
    expect(h.call("path_open", 3, 1, 128, n, 3, 2n, 0n, 0, 0)).toBe(E.noent)
    expect(h.call("path_filestat_get", 3, 1, 128, n, 0)).toBe(E.noent)
  }))

it("file and path stats agree after extending a sparse file", () =>
  withFile((h) => {
    const fd = h.open()
    h.write(fd, ["x"], 11)
    h.ok("fd_filestat_get", fd, 0)
    h.ok("path_filestat_get", 3, 1, 128, h.put(128, "file"), 256)
    expect(h.u64(32)).toBe(12n)
    expect(h.u64(288)).toBe(12n)
    expect(h.u64(8)).toBe(h.u64(264))
  }))

it("a renamed file remains writable through its original handle", () =>
  withFile((h) => {
    const fd = h.open()
    h.seek(fd, 0, 2)
    h.ok("path_rename", 3, 128, h.put(128, "file"), 3, 256, h.put(256, "new"))
    h.seed("file", "second")
    h.write(fd, ["!"])
    expect(h.file("new")).toBe("abcdef!")
    expect(h.file()).toBe("second")
  }))

it("directory reads reflect additions since an earlier scan", () =>
  withFile((h) => {
    h.ok("fd_readdir", 3, 4096, 512, 0n, 0)
    expect(h.u32()).toBe(28)
    h.seed("extra", "")
    h.ok("fd_readdir", 3, 4096, 512, 0n, 0)
    expect(h.u32()).toBe(57)
  }))

it("a directory record encodes the UTF-8 name length in bytes", () =>
  withFile((h) => {
    h.ok("path_create_directory", 3, 128, h.put(128, "docs"))
    h.seed("docs/é", "")
    h.ok("fd_readdir", h.dir("docs"), 4096, 64, 0n, 0)
    expect(h.u32()).toBe(26)
    expect(h.u32(4112)).toBe(2)
    expect(h.data(4120, 2)).toEqual(new TextEncoder().encode("é"))
  }))

it("a zero-length directory buffer leaves the next guest byte untouched", () =>
  withFile((h) => {
    h.put(4096, "!")
    h.ok("fd_readdir", 3, 4096, 0, 0n, 0)
    expect(h.u32()).toBe(0)
    expect(h.data(4096, 1)[0]).toBe(33)
  }))

it("a directory cookie resumes at the next whole name in a multi-entry listing", () =>
  withFile((h) => {
    h.seed("next", "")
    h.ok("fd_readdir", 3, 4096, 28, 0n, 0)
    const cookie = h.u64(4096)
    const first = new TextDecoder().decode(h.data(4120, 4))
    h.ok("fd_readdir", 3, 4096, 28, cookie, 0)
    expect(h.u32()).toBe(28)
    expect([first, new TextDecoder().decode(h.data(4120, 4))].sort()).toEqual(["file", "next"])
  }))

it("a repeated scan can retrieve a name truncated by an earlier small buffer", () =>
  withFile((h) => {
    h.ok("fd_readdir", 3, 4096, 25, 0n, 0)
    expect(h.u32()).toBe(25)
    expect(h.data(4120, 1)[0]).toBe(102)
    h.ok("fd_readdir", 3, 4096, 28, 0n, 0)
    expect(h.u32()).toBe(28)
    expect(new TextDecoder().decode(h.data(4120, 4))).toBe("file")
  }))
