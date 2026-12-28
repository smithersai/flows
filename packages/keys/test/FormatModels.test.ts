import { Schema } from "effect"
import { expect, it } from "vitest"
import { documentOf, sample, stored } from "./serviceFixture.ts"

const accepts = Schema.is(stored)

it("the wire version follows a positive decimal grammar over all short boundary-alphabet tokens", () => {
  const digits = ["0", "1", "9", "-", ".", "a", " ", "_"]
  let words = [""]
  for (let length = 0; length <= 3; length++) {
    for (const word of words) {
      const positive = word.length > 0 && word[0] !== "0" && Array.from(word).every((c) => "0123456789".includes(c))
      expect(accepts("key" + word + "_" + sample)).toBe(positive)
    }
    words = words.flatMap((prefix) => digits.map((c) => prefix + c))
  }
})

it("only the lowercase hex alphabet is permitted at each of the 64 payload positions", () => {
  const alphabet = "0123456789abcdef"
  for (let position = 0; position < 64; position++) {
    for (const symbol of alphabet + "AFgz-_ ") {
      const payload = sample.slice(0, position) + symbol + sample.slice(position + 1)
      expect(accepts("key1_" + payload)).toBe(alphabet.includes(symbol))
    }
  }
})

it("a stored pair is readable exactly when both fields validate independently", () => {
  const read = Schema.is(Schema.Struct({ source: stored, output: stored }))
  const values = ["key1_" + sample, "key2_" + sample, null, "key0_" + sample, sample, ""]
  for (const [i, source] of values.entries()) {
    for (const [j, output] of values.entries()) {
      expect(read({ source, output })).toBe(i < 2 && j < 2)
    }
  }
})

it("all insertion orders of a four-member record have one specified transport order", () => {
  const visit = (prefix: string[], rest: string[]) => {
    if (rest.length === 0) {
      const input = Object.fromEntries(prefix.map((k) => [k, k]))
      expect(documentOf(input)).toBe("{\"10\":\"10\",\"2\":\"2\",\"A\":\"A\",\"a\":\"a\"}")
    } else {
      for (const next of rest) visit([...prefix, next], rest.filter((k) => k !== next))
    }
  }
  visit([], ["a", "2", "10", "A"])
})

it("the object and array transport rules compose for every triple of missing, null and scalar values", () => {
  const values = [undefined, null, false, 0, ""]
  for (const x of values) {
    for (const y of values) {
      for (const z of values) {
        const array = [x, y, z]
        const input = { row: array, fields: { x, y, z } }
        const expected = JSON.stringify({ fields: { x, y, z }, row: array })
        expect(documentOf(input)).toBe(expected)
      }
    }
  }
})
