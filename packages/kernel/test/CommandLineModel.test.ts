import * as ChildProcess from "effect/unstable/process/ChildProcess"
import { describe, expect, it } from "vitest"
import * as CommandLine from "../src/CommandLine.ts"

/**
 * Read the literal subset of POSIX words used below, without executing a shell.
 * Adjacent fragments form one word. An empty quoted fragment still starts a
 * word. Reject unrecognized syntax instead of treating operators as data.
 */
const readWords = (line: string): Array<string> => {
  const words: Array<string> = []
  const fragment = /'([^']*)'|\\([^\n])|[a-z/-]+| +/y
  let word: string | undefined
  while (fragment.lastIndex < line.length) {
    const match = fragment.exec(line)
    if (match === null) throw new Error(`Unexpected syntax in ${JSON.stringify(line)}`)
    const [raw, quoted, escaped] = match
    if (raw.startsWith(" ")) {
      if (word !== undefined) words.push(word)
      word = undefined
    } else {
      word = (word ?? "") + (quoted ?? escaped ?? raw)
    }
  }
  if (word !== undefined) words.push(word)
  return words
}

describe("CommandLine rendering model", () => {
  it("preserves argument boundaries or a single script according to the shell mode", () => {
    // All 111 words of length 0–2 over ten symbols, hence 12,321 ordered pairs.
    const alphabet = ["a", " ", "\t", "\n", "'", "\"", "\\", "$", "|", "🪶"]
    const words = ["", ...alphabet, ...alphabet.flatMap((a) => alphabet.map((b) => a + b))]
    const shell = "/my shell's/bin"
    for (const first of words) {
      for (const second of words) {
        const args = [first, second]
        const script = `print ${first} ${second}`
        const literal = CommandLine.render(ChildProcess.make("print", args))
        const noShell = CommandLine.render(ChildProcess.make("print", args, { shell: false }))
        const verbatim = CommandLine.render(ChildProcess.make("print", args, { shell: true }))
        const custom = CommandLine.render(ChildProcess.make("print", args, { shell }))

        expect(readWords(literal)).toEqual(["print", first, second])
        expect(noShell).toBe(literal)
        expect(verbatim).toBe(script)
        expect(readWords(custom)).toEqual([shell, "-c", script])
      }
    }
  })

  it("keeps stage order and leftmost metadata in every grouping of four mixed stages", () => {
    const pipe = ChildProcess.pipeTo
    const b = ChildProcess.make("expand", ["$name", "", "tail"], { shell: true, cwd: "/b", env: { B: "b" } })
    const c = ChildProcess.make("sort", ["a b"], { shell: "/custom shell", cwd: "/c", env: { C: "c" } })
    const d = ChildProcess.make("sink", ["end\n"], { cwd: "/d", env: { D: "d" } })
    const expected = "'first stage' '' 'a|b' | expand $name  tail | '/custom shell' -c 'sort a b' | sink 'end\n'"

    for (const options of [{}, { cwd: "" }, { env: {} }, { cwd: "/a", env: { A: "a", UNSET: undefined } }]) {
      const a = ChildProcess.make("first stage", ["", "a|b"], { shell: false, ...options })
      for (const pipeline of [
        pipe(pipe(pipe(a, b), c), d),
        pipe(pipe(a, pipe(b, c)), d),
        pipe(pipe(a, b), pipe(c, d)),
        pipe(a, pipe(pipe(b, c), d)),
        pipe(a, pipe(b, pipe(c, d)))
      ]) {
        expect(CommandLine.render(pipeline)).toBe(expected)
        expect(CommandLine.cwd(pipeline)).toBe(options.cwd)
        expect(CommandLine.env(pipeline)).toStrictEqual(options.env)
      }
    }
  })
})
