# @smthrs/run-store

## [Unreleased]

### Fixed

- Heartbeat supervision counts time spent waiting for writes against the
  existing tolerance, including a write that never completes.
- `claimAndOwn` distinguishes a changed stale snapshot from one that still
  needs liveness evidence. Existing admission rules are unchanged.
- Late attempt heartbeats preserve the newer pulse and its checkpoint.
  Equal-time pulses can still update the checkpoint.

### Added

- Split out of `@smthrs/journal`: `RunStore`, `AttemptStore`, and `Ownership`
  now live here, and the package owns the `flows_runs` and `flows_attempts`
  migrations. No schema or behavioural change — see
  `docs/specs/Concepts/Journal Split.md`.
- `Ownership` re-exports the `OwnerId` schema, which `@smthrs/journal` now
  defines because it is the fence `emitDurable` accepts.
