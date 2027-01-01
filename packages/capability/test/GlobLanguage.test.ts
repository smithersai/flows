import { expect, it } from "vitest"
import * as C from "../src/Capability.ts"
import * as P from "../src/Permission.ts"
import { pattern, rule } from "./PolicyFixture.ts"

const words = (alphabet: ReadonlyArray<string>, limit: number): string[] =>
  limit === 0 ? [""] : ["", ...words(alphabet, limit - 1).flatMap((word) => alphabet.map((unit) => word + unit))]

const units = ["a", " ", "/", "\n"]
const maxLength = 4
const resources = words(units, maxLength)
const substitutions: Record<string, ReadonlyArray<string>> = { "*": resources, "?": units, "\\": ["/"] }

// Generate the entire bounded language by concatenating all possible token
// expansions. A longer prefix can never shrink back into the resource domain.
const expand = (glob: string): Set<string> => {
  let prefixes = new Set([""])
  for (const token of glob) {
    const choices = substitutions[token] ?? [token]
    const next = new Set<string>()
    for (const prefix of prefixes) {
      for (const choice of choices) {
        // words() lists shorter expansions first.
        if (prefix.length + choice.length > maxLength) break
        next.add(prefix + choice)
      }
    }
    prefixes = next
  }
  return prefixes
}

it("selects exactly the bounded language of every command glob through five units", () => {
  const globs = words(["a", " ", "\\", "?", "*"], 5)
  const commands = resources.map((resource) => C.make("proc:spawn", resource))
  for (const glob of globs) {
    const expected = expand(glob)
    // Only the final argument group is optional, even for a repeated ' *' suffix.
    if (glob.endsWith(" *")) {
      for (const bare of expand(glob.slice(0, -2))) expected.add(bare)
    }
    const selector = pattern("proc:spawn", glob)
    const mismatch = commands.find((command) => C.matches(selector, command) !== expected.has(command.resource))
    expect(mismatch?.resource, `Unexpected result for glob ${JSON.stringify(glob)}`).toBeUndefined()
  }
})

it("applies an optional argument group after exactly one UTF-16 unit in a configured rule", () => {
  const policy = [[rule("deny", "proc:spawn", "build ? *")], [rule("allow", "proc:*")]]
  const decide = (command: string) => P.evaluate(policy, C.make("proc:spawn", command))

  expect(decide("build x")).toBe("deny")
  expect(decide("build x line\nnext")).toBe("deny")
  expect(decide("build x\tline")).toBe("allow")
  expect(decide("build 📘 line")).toBe("allow")
})
