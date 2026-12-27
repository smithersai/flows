import { bench } from "vitest"
import { Effects, Graph, Markdown, Node } from "../src/index.ts"

const options = { time: 200, warmupTime: 50, throws: true }
const skill = "---\nname: review\ndescription: >-\n  Summarize\n  changes\nallowed-tools: [Read, Find]\n---\n" +
  "Review docs.\n".repeat(256)
const writes = (paths: string[], onConflict: Effects.Declaration["onConflict"] = "serialize") =>
  Effects.make({
    writes: paths,
    reads: [],
    mode: "hermetic",
    onConflict
  })
const dirs = Array.from({ length: 32 }, (_, i) => "dir" + i)
const envelope = writes(dirs.map((dir) => dir + "/**"))
const files = writes(dirs.flatMap((dir) => Array.from({ length: 8 }, (_, i) => dir + "/" + i)))
const batch = (size: number, make: (i: number) => Node.Any) =>
  Node.all(Object.fromEntries(
    Array.from({ length: size }, (_, i) => ["item" + i, make(i)] as const)
  ))
const independent = batch(32, (i) => Node.dynamic({ effects: writes(["file" + i]) }))
const lanes = batch(12, (i) => Node.dynamic({ effects: writes(["pair" + Math.floor(i / 2)], "lane") }))
const stages = Array.from({ length: 16 }, () => Node.dynamic({ model: "review" })).reduce((prev, next) =>
  Node.andThen(prev, next)
)

bench("Lower a skill with a multiline header and long prompt", () => {
  Markdown.lowerSkill(skill)
}, options)
bench("Narrow 256 outputs under 32 directory grants", () => {
  Effects.narrow(envelope, files)
}, options)
bench("Project concrete overlaps for 32 recursive grants", () => {
  Effects.overlaps(files, envelope)
}, options)
bench("Plan 32 independent writers", () => {
  Graph.build(independent)
}, options)
bench("Plan six pairs of editors with lane merges", () => {
  Graph.build(lanes)
}, options)
bench("Plan a 16-step static sequence", () => {
  Graph.build(stages)
}, options)
