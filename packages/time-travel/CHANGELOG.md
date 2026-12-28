# Changelog

## [Unreleased]

### Fixed

- Roll back each handler receipt once if a rewind cannot snapshot or restore
  the workspace. Record any cleanup failure in the audit.
- Reject empty pages that promise more journal history. Stop rewind on a
  detached child lookup error unless the store confirms the child is missing.
- Kept child histories with the run that spawned them when a fork rewinds.
- Rebuilt unfinished attempts from evidence available at the fork frame.
- Removed stale snapshot anchors during truncation in both stores.
- Refused cyclic truncations that would erase the retained history of a run.
- Prevented SQL archive conflicts from silently dropping newer events.
- Preserved migration failure causes and documented the engine schema prerequisite.

### Changed

- `SqlTimeTravelStore` now requires Effect's `SqlClient` service plus
  `DurableWriter` (the renamed `Database` service).

## [0.1.0] - 2026-08-05

### Added

- Initial durable replay, fork, and time-travel store contracts.

### Fixed

- Made SQL forks executable by cloning restartable engine state and durable attempts.
