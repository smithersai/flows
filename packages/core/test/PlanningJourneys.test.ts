import { Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Flow, Graph, Markdown, Node, Placement } from "../src/index.ts"

const draft = (name: string, onConflict: "lane" | "fail" | "serialize") =>
  Markdown.lowerMarkdown({
    name,
    model: name,
    capabilities: ["docs", name],
    placement: "sandbox",
    effects: { writes: ["draft.md"], onConflict }
  }, "Revise the draft.")

describe("Offline author-to-plan journeys", () => {
  it("plans a skill document with local placement and explicit capabilities", () => {
    const skill = Result.getOrThrow(
      Markdown.lowerSkill(
        "---\nname: review\ndescription: Review docs\nallowed-tools: Read Find\n---\nCheck references."
      )
    )
    const configured = skill.pipe(Flow.withCapabilities(["docs"]), Flow.within(Placement.local()), Flow.sealed())
    const input = Schema.decodeUnknownSync(configured.input)({ args: "README.md" })
    const requests: Graph.LayerRequest[] = []
    const graph = Graph.build(configured, input, {
      resolveLayers: (r) => {
        requests.push(r)
        return ["docs"]
      }
    })
    expect(Graph.nodes(graph)).toMatchObject([{ kind: "Dynamic", placement: Placement.local() }])
    expect(requests).toMatchObject([{ model: "smart", capabilities: ["docs"], effects: { tier: "sealed" } }])
    expect(Graph.diagnostics(graph)).toEqual([])
  })
  it("plans a pair of editors with separate lanes and a shared merge environment", () => {
    const copy = draft("copy", "lane")
    const style = draft("style", "serialize")
    const flow = Flow.make({
      capabilities: ["copy", "docs", "style", "audit"],
      body: () =>
        Node.all({
          copy: copy({ args: "grammar" }),
          style: style({ args: "tone" })
        })
    })
    const requests: Graph.LayerRequest[] = []
    const graph = Graph.build(flow, undefined, {
      resolveLayers: (r) => {
        requests.push(r)
        return []
      }
    })
    expect(Graph.conflicts(graph)).toMatchObject([{ strategy: "lane", paths: ["draft.md"] }])
    const merge = requests.find((r) => r.kind === "LaneMerge")
    expect(merge).toMatchObject({
      placement: Placement.sandbox(),
      capabilities: ["copy", "docs", "style"],
      effects: { tier: "compensable" }
    })
    expect(Graph.nodes(graph).filter((n) => n.kind === "FlowCall").every((n) => n.dependencies.includes(merge!.nodeId)))
      .toBe(true)
    expect(Graph.diagnostics(graph)).toEqual([])
  })
  it("repairs a rejected parallel edit by feeding the first draft into the second pass", () => {
    const copy = draft("copy", "fail")
    const revise = draft("revise", "lane")
    const first = copy({ args: "notes" })
    const parallel = Graph.build(Node.all({ first, second: revise({ args: "notes" }) }))
    expect(Graph.diagnostics(parallel)).toMatchObject([{ code: "write_conflict", paths: ["draft.md"] }])
    const serial = Graph.build(first.pipe(Node.andThen((text) => revise({ args: text }))))
    expect(Graph.conflicts(serial)).toEqual([])
    expect(Graph.diagnostics(serial)).toEqual([])
    expect(Graph.edges(serial)).toContainEqual({ from: "root.andThen", to: "root.then.flow", reason: "continuation" })
  })
  it("places a client review after two remote collection steps with a deferred formatter", () => {
    const collect = Markdown.lowerMarkdown({ placement: "remote", model: "reader" }, "Extract facts")
    const review = Markdown.lowerMarkdown({ placement: "client", model: "reviewer" }, "Review")
    const report = Flow.make({
      input: Schema.String,
      body: (args) =>
        Node.all({ a: collect({ args }), b: collect({ args: "index" }) }).pipe(
          Node.map(({ a, b }) => a + b),
          Node.andThen((summary) => review({ args: summary }))
        )
    })
    const graph = Graph.build(report, "docs")
    expect(Graph.nodes(graph).filter((n) => n.kind === "Dynamic").map((n) => n.placement)).toEqual([
      Placement.remote(),
      Placement.remote(),
      Placement.client()
    ])
    expect(Graph.edges(graph)).toContainEqual({ from: "root.andThen", to: "root.then", reason: "continuation" })
  })
  it("replans a markdown agent after correcting a directory-only write envelope", () => {
    const agent = draft("write", "fail")
    const pipeline = Flow.make({ body: () => agent({ args: "release notes" }) })
    const restrict = (path: string) =>
      Flow.withEffects(pipeline, { reads: [], writes: [path], onConflict: "fail", mode: "hermetic" })
    expect(Graph.diagnostics(Graph.build(restrict("generated/**")))).toMatchObject([{
      code: "effect_outside_envelope",
      paths: ["draft.md"]
    }])
    expect(Graph.diagnostics(Graph.build(restrict("draft.md")))).toEqual([])
    expect(pipeline.effects).toBeUndefined()
  })
  it("routes multiple invocations of the same builder by the individual input", () => {
    const classify = Flow.make({
      input: Schema.String,
      body: (topic) => Node.dynamic({ model: topic === "code" ? "developer" : "editor" })
    })
    const plan = Flow.make({ body: () => Node.all({ docs: classify("docs"), code: classify("code") }) })
    const models = new Map<string, string>()
    Graph.build(plan, undefined, {
      resolveLayers: (r) => {
        if (r.model !== undefined) models.set(r.nodeId, r.model)
        return []
      }
    })
    expect([...models]).toEqual([["root.all.docs.flow", "editor"], ["root.all.code.flow", "developer"]])
  })
})
