import { expect, it } from "vitest"
import { documentOf, wire } from "./serviceFixture.ts"

it("orders integer-like property names lexically even though JS enumerates them numerically", () => {
  expect(documentOf({ "2": "two", "10": "ten", "1": "one" })).toBe("{\"1\":\"one\",\"10\":\"ten\",\"2\":\"two\"}")
})

it("orders member names by unescaped characters before writing JSON escapes", () => {
  expect(documentOf({ A: 1, "\n": 2, "\"": 3 })).toBe(String.raw`{"\n":2,"\"":3,"A":1}`)
})

it("uses UTF-16 ordering for an astral name beside a high BMP name", () => {
  expect(documentOf({ "דּ": 1, "😀": 2, "€": 3 })).toBe("{\"€\":3,\"😀\":2,\"דּ\":1}")
})

it("sorts records inside arrays without reordering the records themselves", () => {
  expect(documentOf([{ z: 2, x: 1 }, { z: 1, x: 0 }])).toBe("[{\"x\":1,\"z\":2},{\"x\":0,\"z\":1}]")
})

it("preserves the original composed and decomposed Unicode in text fields", () => {
  expect(documentOf(["é", "e\u0301"])).toBe("[\"é\",\"e\u0301\"]")
})

it("escapes control characters using short escapes where available and lowercase hex elsewhere", () => {
  expect(documentOf("\0\b\t\n\f\r\u001f")).toBe(String.raw`"\u0000\b\t\n\f\r\u001f"`)
})

it("leaves slashes, non-ASCII text and HTML characters literal", () => {
  expect(documentOf("</資料> & /")).toBe("\"</資料> & /\"")
})

it("escapes embedded quote and backslash characters exactly once", () => {
  expect(documentOf("a\"b\\c")).toBe(String.raw`"a\"b\\c"`)
})

it("preserves a leading byte order mark inside a string as content", () => {
  expect(documentOf("\ufefftext")).toBe("\"\ufefftext\"")
})

it("serializes a preformatted JSON string as text instead of parsing it", () => {
  expect(documentOf("{\"already\":\"json\"}")).toBe(String.raw`"{\"already\":\"json\"}"`)
})

it("treats a stored key as ordinary string input to fresh derivation", () => {
  expect(documentOf(wire)).toBe("\"" + wire + "\"")
})

it("crosses the decimal and exponent formatting thresholds using JSON number syntax", () => {
  expect(documentOf([1e-7, 1e-6, 1e20, 1e21])).toBe("[1e-7,0.000001,100000000000000000000,1e+21]")
})

it("serializes finite binary64 range limits without rounding them to zero or infinity", () => {
  expect(documentOf([Number.MIN_VALUE, Number.MAX_VALUE])).toBe("[5e-324,1.7976931348623157e+308]")
})

it("uses the represented decimal value after parsing a high-precision JSON numeral", () => {
  expect(documentOf(JSON.parse("333333333.33333329"))).toBe("333333333.3333333")
})

it("normalizes absent values according to each level of a mixed array and object", () => {
  expect(documentOf({ a: [{ omit: undefined }, undefined, null], omit: undefined, b: false })).toBe(
    "{\"a\":[{},null,null],\"b\":false}"
  )
})

it("accepts immutable inputs without sorting their original fields in place", () => {
  const fields = Object.freeze({ z: "last", a: "first" })
  expect(documentOf(Object.freeze({ fields }))).toBe("{\"fields\":{\"a\":\"first\",\"z\":\"last\"}}")
  expect(Object.keys(fields)).toEqual(["z", "a"])
})

it("serializes a shared record at every occurrence without treating it as a cycle", () => {
  const shared = { unit: "ms" }
  expect(documentOf({ value: shared, defaults: shared })).toBe(
    "{\"defaults\":{\"unit\":\"ms\"},\"value\":{\"unit\":\"ms\"}}"
  )
})

it("a serializer sees only fields intended for JSON transport", () => {
  const item = Object.defineProperty({ visible: true, [Symbol("local")]: 2 }, "local", { value: 1, enumerable: false })
  expect(documentOf(item)).toBe("{\"visible\":true}")
})
