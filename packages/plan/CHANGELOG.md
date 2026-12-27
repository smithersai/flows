# @smthrs/plan

## [Unreleased]

### Fixed

- Keep the original operation and each layer of declared values in nested `Node.capture` calls.
- Preserve producer order when writers overlap and follow forward dependencies during plan growth.
- Reject skipped generations and mismatched plan headers in `PlanStore.append`.
- Name placement and nondeterminism changes in plan diffs.

### Breaking Changes

- Constants and call payloads containing `Date`, `Map` or `Set` now throw a
  `TypeError` to prevent silent data loss. Convert them to plain data first.
- A flow call's `KeyMaterial.body` no longer has a body-less shape. `Flow.make`
  requires `body` under `docs/specs/Concepts/Unified Flow Authoring.md`, so
  `@smthrs/flow` never records `declaration.body: undefined` for a call whose
  declaration survived beside its AST. `StepKey.content` therefore folds a body
  digest into every such node, and the keys `Plan.compile` derives for the flow
  calls that previously carried none move with it.

### Added

- The persisted plan: `Plan` (compile, append, conflict annotation),
  `PlanStore` (append-only SQL, migration block `4000`), `PlanDiff`, and the
  `KeyMaterial` → `StepKey` compiler revived from the module deleted at
  `f5f3dda` — now producing `@smthrs/keys` `Key` values rather than a second
  digest format.
