import { Option, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Annotations, Markdown, Placement } from "../src/index.ts"

const fields = "name: review\ndescription: Review docs"
const doc = (yaml: string) => "---\n" + yaml + "\n---"
const read = (yaml: string) => Result.getOrThrow(Markdown.parseSkill(doc(yaml)))
const reject = (source: string, code: Markdown.MarkdownErrorCode) => {
  const result = Markdown.parseSkill(source)
  if (Result.isSuccess(result)) throw new Error("Expected a markdown diagnostic")
  expect(result.failure).toBeInstanceOf(Markdown.MarkdownError)
  expect(result.failure.code).toBe(code)
}

describe("Skill document boundaries", () => {
  it("requires a leading fence even if metadata follows a heading", () => {
    reject("# Docs\n" + doc(fields), "skill_missing_frontmatter")
  })
  it("reports an unterminated header before interpreting the YAML", () => {
    reject("---\nname: [\n", "skill_missing_frontmatter")
  })
  it("does not interpret a longer horizontal rule as the closing fence", () => {
    reject("---\n" + fields + "\n----\n", "skill_missing_frontmatter")
  })
  it("accepts spaces and tabs after the closing delimiter", () => {
    expect(Result.getOrThrow(Markdown.parseSkill(doc(fields) + " \t\nBody")).body).toBe("Body")
  })
  it("allows a document ending immediately after its header", () => {
    expect(read(fields).body).toBe("")
  })
  it("treats indented separators as part of a literal description", () => {
    expect(read("name: x\ndescription: |-\n  start\n  ---\n  end").description).toBe("start\n---\nend")
  })
  it("does not parse frontmatter again inside the prompt", () => {
    const nested = doc("name: [") + "\nExample"
    expect(Result.getOrThrow(Markdown.parseSkill(doc(fields) + "\n" + nested)).body).toBe(nested)
  })
  it("rejects a YAML sequence even if it contains a complete skill", () => {
    reject(doc("- name: x\n  description: y"), "skill_invalid_frontmatter")
  })
  it("rejects duplicate declarations instead of selecting the last name", () => {
    reject(doc(fields + "\nname: other"), "skill_invalid_frontmatter")
  })
  it("rejects names containing only whitespace", () => {
    reject(doc("name: '   '\ndescription: review"), "skill_missing_name")
  })
  it("checks name before description or tools when multiple fields are invalid", () => {
    reject(doc("name: [x]\ndescription: {}\nallowed-tools: {}"), "skill_missing_name")
  })
  it("requires a scalar description even for localized metadata", () => {
    reject(doc("name: x\ndescription: {en: example}"), "skill_missing_description")
  })
  it("rejects a blank literal description", () => {
    reject(doc("name: x\ndescription: |-\n  "), "skill_missing_description")
  })
  it("retains surrounding spaces on nonblank quoted values", () => {
    expect(read("name: ' x '\ndescription: ' keep '")).toMatchObject({ name: " x ", description: " keep " })
  })
  it("uses failsafe strings for numbers, nulls and booleans throughout metadata", () => {
    expect(read("name: 001\ndescription: true\nmeta: [null, false, 1.0]")).toMatchObject({
      name: "001",
      description: "true",
      extra: { meta: ["null", "false", "1.0"] }
    })
  })
  it("resolves YAML aliases before extracting allowed tools", () => {
    const skill = read(fields + "\ndefaults: &tools [Read, Write]\nallowed-tools: *tools")
    expect(skill.allowedTools).toEqual(["Read", "Write"])
    expect(skill.extra).toEqual({ defaults: ["Read", "Write"] })
  })
  it("rejects a tool mapping", () => {
    reject(doc(fields + "\nallowed-tools: {Read: docs}"), "skill_invalid_frontmatter")
  })
  it("rejects a mixed list rather than partially retaining tools", () => {
    reject(doc(fields + "\nallowed-tools: [Read, [Write]]"), "skill_invalid_frontmatter")
  })
  it("leaves quoted tool sequence entries intact including spaces and repetitions", () => {
    expect(read(fields + "\nallowed-tools: ['Read docs', Edit, Edit]").allowedTools).toEqual([
      "Read docs",
      "Edit",
      "Edit"
    ])
  })
  it("drops empty tokens from multiline scalar tool lists", () => {
    expect(read(fields + "\nallowed-tools: |\n  Read   Edit\n\n  Write").allowedTools).toEqual([
      "Read",
      "Edit",
      "Write"
    ])
  })
  it("does not treat unknown spelling as a tool declaration", () => {
    expect(read(fields + "\nallowedTools: Read")).toMatchObject({ allowedTools: [], extra: { allowedTools: "Read" } })
  })
  it("propagates validation failures through lowering", () => {
    const result = Markdown.lowerSkill(doc(fields + "\nallowed-tools: {}"))
    expect(Result.isFailure(result) && result.failure.code).toBe("skill_invalid_frontmatter")
  })
  it("keeps skill extension fields separate from runtime options", () => {
    const flow = Result.getOrThrow(
      Markdown.lowerSkill(doc(fields + "\nmodel: other\nplacement: local\ncapabilities: [edit]"))
    )
    expect(flow.capabilities).toEqual([])
    expect(flow.implementation).toMatchObject({ model: "smart", flows: [] })
    expect(Option.isNone(Annotations.getOption(flow.annotations, Annotations.Placement))).toBe(true)
  })
})

describe("Markdown calling convention", () => {
  it("requires string arguments and returns text", () => {
    const flow = Markdown.lowerMarkdown({}, "")
    const accepts = Schema.is(flow.input)
    expect([accepts({ args: "" }), accepts({}), accepts({ args: 42 })]).toEqual([true, false, false])
    expect(flow.output).toBe(Schema.String)
  })
  it("keeps runtime arguments out of the prompt until rendering", () => {
    const flow = Markdown.lowerMarkdown({}, "Template")
    expect(flow({ args: "details" }).ast).toMatchObject({ input: { args: "details" } })
    expect(flow.body?.({ args: "details" }).ast).toMatchObject({ prompt: "Template" })
  })
  it("retains a tier-only declaration with the default conflict policy", () => {
    expect(Markdown.lowerMarkdown({ effects: { tier: "irreversible" } }, "").effects).toEqual({
      reads: [],
      writes: [],
      tier: "irreversible",
      mode: "hermetic",
      onConflict: "serialize"
    })
  })
  it("does not assign a default placement to standalone markdown", () => {
    const flow = Markdown.lowerMarkdown({}, "Review")
    expect(Option.isNone(Annotations.getOption(flow.annotations, Annotations.Placement))).toBe(true)
  })
  it("maps each supported execution site to its corresponding placement", () => {
    for (const placement of ["sandbox", "client", "local", "remote"] as const) {
      const flow = Markdown.lowerMarkdown({ placement }, "")
      expect(Option.getOrThrow(Annotations.getOption(flow.annotations, Annotations.Placement))).toEqual(
        Placement[placement]()
      )
    }
  })
})
