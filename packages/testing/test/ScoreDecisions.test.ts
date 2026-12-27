import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ciGrade, expectScores, type ScoreSample, suite } from "../src/ScoreGate.ts"

const score = (value: number, name = "a"): ScoreSample => ({
  case: name,
  stepKey: "step",
  scorer: "reader",
  kind: "score",
  value
})
const skip = (reason: string): ScoreSample => ({
  case: "b",
  stepKey: "step",
  scorer: "reader",
  kind: "inconclusive",
  reason
})
const gate = (...samples: ScoreSample[]) => expectScores(samples)
const run = Effect.runSync
const failed = <A, E>(effect: Effect.Effect<A, E>) => run(Effect.flip(effect))
const passed = { _tag: "Passed" }
const uncertain = (...reasons: string[]) => ({ _tag: "Inconclusive", reasons })

describe("Gate decisions", () => {
  it("treats an empty minimum as inconclusive even with a zero threshold", () => {
    expect(run(gate().min(0))).toEqual(uncertain("No score samples for min gate"))
  })
  it("distinguishes a missing case from a zero score", () => {
    expect(run(gate(score(0)).perCase({ a: 0, b: 0 }))).toEqual(uncertain("No score samples for case b"))
  })
  it("does not require observations for an empty list of case requirements", () => {
    expect(run(gate().perCase({}))).toEqual(passed)
  })
  it("weights observations individually when case sizes differ", () => {
    const data = gate(score(1), score(1), score(1), score(0, "b"))
    expect(run(data.mean(0.75))).toEqual(passed)
    expect(failed(data.mean(0.76))).toMatchObject({ actual: 0.75 })
  })
  it("compares the lowest score across scorers for a named case", () => {
    const samples = gate(score(1), { ...score(0.25), scorer: "checker" }, score(0, "b"))
    expect(failed(samples.perCase({ a: 0.5 }))).toMatchObject({ code: "case_below_threshold", actual: 0.25 })
  })
  it("excludes unrequested low scores from case minima", () => {
    expect(run(gate(score(1), score(0, "b")).perCase({ a: 1 }))).toEqual(passed)
  })
  it("validates all case thresholds before handling absent cases", () => {
    expect(failed(gate().perCase({ a: 1, b: 2 }))).toMatchObject({ code: "invalid_threshold", threshold: 2 })
  })
  it("validates threshold before invalid observations", () => {
    expect(failed(gate(score(-1)).min(2))).toMatchObject({ code: "invalid_threshold", actual: 2 })
  })
  it("validates even observations from cases excluded by the gate", () => {
    expect(failed(gate(score(1), score(2, "other")).perCase({ a: 1 }))).toMatchObject({
      code: "invalid_score",
      actual: 2
    })
  })
  it("reports the first invalid score despite a missing judge", () => {
    expect(failed(gate(skip("offline"), score(-1), score(2)).mean(0))).toMatchObject({
      code: "invalid_score",
      actual: -1
    })
  })
  it("preserves reason order without adding a missing-data reason to mixed results", () => {
    expect(run(gate(skip("busy"), score(0), skip("retry")).mean(1))).toEqual(uncertain("busy", "retry"))
  })
  it("keeps a partial panel from producing a minimum failure", () => {
    expect(run(gate(score(0), skip("absent")).min(1))).toEqual(uncertain("absent"))
  })
  it("propagates judge uncertainty before looking up a missing case", () => {
    expect(run(gate(skip("offline")).perCase({ a: 1 }))).toEqual(uncertain("offline"))
  })
  it("reports a missing minimum after every inconclusive observation", () => {
    expect(run(gate(skip("x"), skip("y")).min(1))).toEqual(uncertain("x", "y", "No score samples for min gate"))
  })
})

describe("Suite reports", () => {
  const cases = [{ name: "a", input: 1 }, { name: "b", input: 2 }]
  it("defers the case runner and runs it again on each execution", () => {
    const seen: number[] = []
    const evaluation = suite({
      cases,
      run: ({ input, name }) => {
        seen.push(input)
        return Effect.succeed([score(1, name)])
      }
    })
    expect(seen).toEqual([])
    run(evaluation)
    run(evaluation)
    expect(seen).toEqual([1, 2, 1, 2])
  })
  it("collects every observation before rejecting a global gate", () => {
    const seen: string[] = []
    const evaluation = suite({
      cases,
      gates: { min: 1 },
      run: ({ name }) => {
        seen.push(name)
        return Effect.succeed([score(0, name)])
      }
    })
    expect(failed(evaluation)).toMatchObject({ code: "min_below_threshold" })
    expect(seen).toEqual(["a", "b"])
  })
  it("combines missing observations across global and individual gates", () => {
    const result = run(
      suite({
        cases: [{ name: "a", input: 0, minScore: 1 }],
        run: () => Effect.succeed([]),
        gates: { mean: 1, min: 0 }
      })
    )
    expect(result.verdict).toEqual(
      uncertain("No score samples for mean gate", "No score samples for min gate", "No score samples for case a")
    )
  })
  it("looks up individual minima by the requested case name", () => {
    const report = run(
      suite({ cases: [{ name: "a", input: 0, minScore: 1 }], run: () => Effect.succeed([score(1, "alias")]) })
    )
    expect(report.verdict).toEqual(uncertain("No score samples for case a"))
  })
  it("retains successful samples in an inconclusive case", () => {
    const samples = [score(1), skip("late")]
    const report = run(suite({ cases: cases.slice(0, 1), run: () => Effect.succeed(samples) }))
    expect(report.cases).toEqual([{ name: "a", verdict: uncertain("late"), samples }])
    expect(report.samples).toEqual(samples)
  })
  it("orders reasons by invocation and preserves repetitions", () => {
    const report = run(suite({ cases, run: ({ name }) => Effect.succeed([skip(name), skip("retry")]) }))
    expect(report.verdict).toEqual(uncertain("a", "retry", "b", "retry"))
  })
  it("prioritizes the mean diagnostic when all gates miss", () => {
    const failure = failed(
      suite({
        cases: [{ name: "a", input: 0, minScore: 1 }],
        run: () => Effect.succeed([score(0)]),
        gates: { mean: 0.5, min: 0.75 }
      })
    )
    expect(failure).toMatchObject({ code: "mean_below_threshold", threshold: 0.5 })
  })
  it("still rejects a low individual case after a passing aggregate", () => {
    const failure = failed(
      suite({
        cases: cases.map((c) => ({ ...c, minScore: 0.25 })),
        run: ({ name, input }) => Effect.succeed([score(input - 1, name)]),
        gates: { mean: 0.5 }
      })
    )
    expect(failure).toMatchObject({ code: "case_below_threshold", actual: 0 })
  })
  it("keeps later environment failures from being masked by an earlier low score", () => {
    const report = run(
      suite({
        cases,
        run: ({ name }) => name === "a" ? Effect.succeed([score(0)]) : Effect.fail("offline"),
        gates: { min: 1 }
      })
    )
    expect(report.verdict).toMatchObject({ _tag: "Inconclusive", reasons: [expect.stringContaining("Case 'b'")] })
    expect(report.samples).toEqual([score(0)])
  })
  it("summarizes sample count separately from case count", () => {
    const report = run(suite({ cases, run: ({ name }) => Effect.succeed([score(1, name), score(0, name)]) }))
    expect(ciGrade(report)).toEqual({ exitCode: 0, summary: "passed: 2 case(s), 4 sample(s)" })
  })
  it("includes all inconclusive reasons in the CI summary", () => {
    const report = run(suite({ cases, run: ({ name }) => Effect.succeed([skip(name)]) }))
    expect(ciGrade(report)).toEqual({ exitCode: 5, summary: "inconclusive: a; b" })
  })
})
