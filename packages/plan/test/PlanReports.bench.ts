import { bench, describe } from "vitest"
import * as FileSet from "../src/FileSet.ts"
import * as KeyMaterial from "../src/KeyMaterial.ts"
import * as Node from "../src/Node.ts"
import { diff } from "../src/PlanDiff.ts"
import * as Planned from "../src/Planned.ts"
import { node, pending, plan, ref } from "./PlanCases.ts"

const options = { time: 200, warmupTime: 60, warmupIterations: 3, throws: true }
const ids = Array.from({ length: 500 }, (_, i) => "module-" + i)
const before = plan(...ids.map((id) => node(id)))
const reordered = plan(...before.nodes.slice().reverse())
const edited = plan(
  ...ids.map((id, i) => i % 10 === 0 ? node(id, 2, { body: { action: id, changes: [i] } }) : node(id))
)
const uses = ids.flatMap((id) => [ref(id, "files"), pending(id)])
const previous = plan(...before.nodes, node("bundle", 4, { inputs: uses }))
const next = plan(...edited.nodes, node("bundle", 5, { inputs: uses }))
const material = node("bundle", 1, { inputs: uses }).material
const planned = Planned.make<{ readonly output: string }>("build")
const rows = ids.map((name) => ({ name, result: planned.output, attributes: ["source", "generated"] }))
const glob: FileSet.Glob = { _tag: "Glob", include: ["src/**/*.ts"], exclude: ["**/generated/**"] }
const paths = ids.map((id, index) => "src/" + id + (index % 2 ? "/generated" : "/lib") + "/file.ts")

describe("plan consumers", () => {
  bench("compare 500 unchanged nodes in reverse order", () => {
    const report = diff(before, reordered)
    if (report.unchanged.length !== 500 || report.unchanged[0] !== "module-499") throw new Error("wrong order")
  }, options)

  bench("attribute sparse body edits in a 500 node snapshot", () => {
    const report = diff(before, edited)
    if (report.rekeyed.length !== 50 || report.rekeyed[0]?.changed[0] !== "body") throw new Error("wrong edit report")
  }, options)

  bench("propagate upstream edits into a 1000-input consumer", () => {
    const report = diff(previous, next)
    const last = report.rekeyed.at(-1)
    if (last?.id !== "bundle" || last.changed.length !== 100) throw new Error("wrong input attribution")
  }, options)

  bench("collapse mixed pending and projected references", () => {
    const deps = KeyMaterial.dependencies(material)
    if (deps.length !== 500 || deps[499] !== "module-499") throw new Error("unexpected dependencies")
  }, options)

  bench("snapshot 500 payload rows with symbolic projections", () => {
    const ast = Node.succeed(rows).ast
    if (ast._tag !== "Succeed" || !Array.isArray(ast.value) || ast.value.length !== rows.length) {
      throw new Error("incomplete payload")
    }
  }, options)

  bench("select concrete source files with generated directories excluded", () => {
    let selected = 0
    for (const path of paths) if (FileSet.overlaps(path, glob)) selected++
    if (selected !== 250) throw new Error("wrong selected set")
  }, options)
})
