import { posix, win32 } from "node:path"
import { expect, it } from "vitest"
import * as C from "../src/Capability.ts"

const names = [".", "..", "..x", "work", "WORK", "workshop"]
const paths = (depth: number): string[][] =>
  depth === 0 ? [[]] : [[], ...paths(depth - 1).flatMap((parent) => names.map((name) => [...parent, name]))]

const suffixes = paths(4)

it.each([
  { path: posix, workspaceRoot: "/" },
  { path: posix, workspaceRoot: "/work" },
  { path: posix, workspaceRoot: "/work/..x" },
  { path: win32, workspaceRoot: "C:\\" },
  { path: win32, workspaceRoot: "C:\\Work" },
  { path: win32, workspaceRoot: "C:\\Work\\..x" }
])("classifies writes by the relative route from $workspaceRoot to the destination", ({ path, workspaceRoot }) => {
  // Absolute workspace roots keep Node's resolution independent of the host cwd.
  // An absolute result of relative() indicates that the destination changed drives.
  for (const prefix of path === posix ? ["", "/"] : ["", "c:\\", "D:\\"]) {
    for (const parts of suffixes) {
      const resource = prefix + parts.join(path.sep)
      const destination = path.resolve(workspaceRoot, resource)
      const route = path.relative(workspaceRoot, destination)
      const outside = path.isAbsolute(route) || route.split(path.sep)[0] === ".."
      const tier = C.tierOf(C.make("fs:write", resource), { workspaceRoot })
      expect(tier, JSON.stringify(resource)).toBe(outside ? "irreversible" : "compensable")
    }
  }
})

it("uses the final destination when a mixed-separator path leaves and re-enters a relative workspace", () => {
  const options = { workspaceRoot: "../jobs/./tmp/../work" }
  const classify = (resource: string) => C.tierOf(C.make("fs:write", resource), options)

  expect(classify("..\\work//result")).toBe("compensable")
  expect(classify("..\\workshop//result")).toBe("irreversible")
  expect(classify("../../jobs\\work")).toBe("compensable")
  expect(classify("../../../jobs\\work")).toBe("irreversible")
})
