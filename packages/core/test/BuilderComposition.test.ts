import { Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Annotations, Effects, Flow, Node, Placement } from "../src/index.ts"

const declaration = Effects.make({ reads: ["src"], writes: ["out"], mode: "expected", onConflict: "lane" })
const site = Placement.remote({ profile: "worker", target: "east" })

describe("Callable declarations", () => {
  it("does not enable a dynamic body from a prompt alone", () => {
    const flow = Flow.make({ prompt: "review" })
    expect(flow.body).toBeUndefined()
    expect(flow.implementation).toBeUndefined()
  })
  it("supports agents explicitly configured without tools or a seat", () => {
    const flow = Flow.agent({ flows: [], prompt: "review" })
    expect(flow.body?.(undefined).ast).toMatchObject({ _tag: "Dynamic", flows: [], prompt: "review" })
  })
  it("gives explicit bodies precedence over dynamic defaults", () => {
    const flow = Flow.make({ body: () => Node.succeed(42), model: "smart", flows: ["other"] })
    expect(flow.implementation?._tag).toBe("Body")
    expect(flow.body?.(undefined).ast).toMatchObject({ _tag: "Succeed", value: 42 })
  })
  it("preserves mixed unresolved and callable references in declaration order", () => {
    const child = Flow.make({ name: "lookup" })
    const flow = Flow.make({ flows: ["start", child, "end"] })
    const ast = flow.body?.(undefined).ast
    if (ast?._tag !== "Dynamic") throw new Error("Missing dynamic body")
    expect(ast.flows).toEqual(["start", child, "end"])
    expect(flow.implementation).toMatchObject({ flows: ast.flows })
  })
  it("keeps user-facing metadata and schemas through all flow decorators", () => {
    const initial = Flow.make({
      name: "review",
      description: "Review docs",
      input: Schema.String,
      output: Schema.String,
      model: "smart"
    })
    const final = initial.pipe(
      Flow.within(site),
      Flow.withCapabilities(["read"]),
      Flow.withEffects(declaration),
      Flow.sealed()
    )
    expect(final.name).toBe("review")
    expect(final.description).toBe("Review docs")
    expect(final.input).toBe(initial.input)
    expect(final.output).toBe(initial.output)
    expect(final.implementation).toEqual(initial.implementation)
    expect(final("docs").ast).toMatchObject({ target: { name: "review" }, input: "docs" })
  })
  it("leaves anonymous calls unnamed despite function name inference", () => {
    const flow = Flow.make({ model: "small" })
    expect(flow.name).toBeUndefined()
    expect(flow(undefined).ast).toMatchObject({ target: { name: undefined } })
  })
  it("keeps declaration-only calls unavailable after decoration", () => {
    const flow = Flow.make({ name: "draft" }).pipe(Flow.within(site), Flow.sealed())
    expect(() => flow(undefined)).toThrow("Cannot call flow \"draft\" without a body")
  })
  it("reports anonymous declaration failures without interpolating undefined", () => {
    expect(() => Flow.make({})(undefined)).toThrow("Cannot call a flow without a body")
  })
  it("keeps the latest placement while retaining earlier flow versions", () => {
    const remote = Flow.within(Flow.make({}), site)
    const local = remote.pipe(Flow.within(Placement.local()))
    expect(Option.getOrThrow(Annotations.getOption(remote.annotations, Annotations.Placement))).toEqual(site)
    expect(Option.getOrThrow(Annotations.getOption(local.annotations, Annotations.Placement))).toEqual(
      Placement.local()
    )
  })
  it("can replace an already sealed declaration without merging policies", () => {
    const flow = Flow.make({}).pipe(Flow.sealed(), Flow.withEffects(declaration))
    expect(flow.effects).toEqual(declaration)
  })
  it("distinguishes a flow definition, a call and a plain schema pair", () => {
    const flow = Flow.make({ model: "smart" })
    expect(Node.isNode(flow)).toBe(false)
    expect(Flow.isFlow(flow(undefined))).toBe(false)
    expect(Flow.isFlow({ input: flow.input, output: flow.output })).toBe(false)
  })
})

describe("Composite nodes", () => {
  it("preserves a node passed as literal data without flattening it", () => {
    const inner = Node.succeed(0)
    const ast = Node.succeed(inner).ast
    expect(ast._tag === "Succeed" && ast.value).toBe(inner)
  })
  it("copies the member table at construction time", () => {
    const members = { x: Node.succeed(1) }
    const all = Node.all(members)
    members.x = Node.succeed(2)
    expect(all.ast).toMatchObject({ nodes: { x: { value: 1 } } })
  })
  it("reports the first invalid member after a valid sibling", () => {
    const build = () => Node.all({ ok: Node.succeed(null), second: null as never, third: false as never })
    expect(build).toThrow(expect.objectContaining({ code: "invalid_all_member", member: "second" }))
  })
  it("retains both labels for a shared child", () => {
    const child = Node.dynamic({})
    const { ast } = Node.all({ a: child, b: child })
    if (ast._tag !== "All") throw new Error("Missing group")
    expect(ast.nodes.a).toBe(child.ast)
    expect(ast.nodes.b).toBe(child.ast)
  })
  it("attaches a lane to a mapped result independently of its source", () => {
    const source = Node.lane(Node.succeed(0), { id: "before" })
    const { ast } = source.pipe(Node.map((n) => n + 1), Node.lane({ id: "after" }))
    if (ast._tag !== "Map") throw new Error("Missing map")
    expect(Option.getOrThrow(Annotations.getOption(ast.annotations, Annotations.Lane))).toEqual({ id: "after" })
    expect(Option.getOrThrow(Annotations.getOption(ast.first.annotations, Annotations.Lane))).toEqual({ id: "before" })
  })
  it("replaces the entire lane record when reassigning work", () => {
    const node = Node.succeed(0).pipe(Node.lane({ id: "a", landing: "manual" }), Node.lane({ id: "b" }))
    expect(Option.getOrThrow(Annotations.getOption(node.ast.annotations, Annotations.Lane))).toEqual({ id: "b" })
  })
  it("keeps inline effects separate from an overriding annotation", () => {
    const sealed = Effects.sealed(declaration)
    const { ast } = Node.dynamic({ effects: declaration }).pipe(Node.withEffects(sealed))
    expect(ast._tag === "Dynamic" && ast.effects).toBe(declaration)
    expect(Option.getOrThrow(Annotations.getOption(ast.annotations, Annotations.Effects))).toBe(sealed)
  })
  it("preserves explicit next-node annotations when decorating a sequence", () => {
    const next = Node.within(Node.dynamic({}), site)
    const { ast } = Node.succeed(0).pipe(Node.andThen(next), Node.within(Placement.client()))
    expect(ast._tag === "AndThen" && ast.next).toBe(next.ast)
  })
  it("snapshots all placement options when sharing mutable configuration", () => {
    const options = { image: "base", profile: "review", target: "west" }
    const placements = [Placement.remote(options), Placement.sandbox(options)]
    options.target = "east"
    for (const placement of placements) {
      expect(placement).toMatchObject({ image: "base", profile: "review", target: "west" })
    }
  })
})
