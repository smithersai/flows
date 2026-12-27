# /testing

## [Unreleased]

### Added

- Added the testing and conformance package scaffold.
- Added scoped Vitest and deterministic layer adapters, core graph and journal
  assertions, typed fixture replay, host conformance, and score gates.
- Added executable identity, interruption, replay, and race conformance pins
  with restartable in-memory reference-engine coverage.
- Added production-only Smithers parity accounting: real owning-package tests
  are linked and missing runtime contracts are explicit gaps.
- Added behavior-level OpenCode source accounting and stable `TASK_TIMEOUT` /
  `RALPH_MAX_REACHED` typed failures.

### Fixed

- Refuse occupied host probe paths, request exclusive creation and remove the scratch file only after creation succeeds.
- Join the active execution on resume and let callers retry a rejected submission without leaving other callers waiting.
- Compare plan edges by both endpoints even when a node name contains the arrow separator.
- Keep generated execution IDs distinct from explicit ones and respect interrupts after suspension.
- Match unordered recorded requests by model as well as request shape.

- Isolate race results from unrelated steps during replay and record synchronous step failures.
- Compare errors, dates, maps, sets and bigints when checking journal divergence.
- Keep running score suites after synchronous faults, report inconclusive judge results without gates,
  and apply each case minimum to its own samples.

- Removed the test-owned omnibus capability simulator and false production
  parity claims.
- Replaced hand-written conformance polling loops with bounded Effect
  schedules while retaining live-clock timeout behavior.

## [0.1.0]

### Added

- Initial release.
