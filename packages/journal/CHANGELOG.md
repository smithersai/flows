# @smthrs/journal

## [Unreleased]

### Fixed

- Avoid reporting a committed batch as lost when automatic checkpoint capture is interrupted.
- Discarded rolled-back savepoint entries from journal notifications and producer deduplication.
- Prevented manual and automatic checkpoints from skipping earlier queued entries on the same journal.
- Counted lossy queue evictions, dropped admissions and failed batch records separately from emission receipts.

- Prevented concurrent journal admissions from blocking writes inside open transactions.
- Kept local replay cursors behind pending rows and refreshed allocation after sequence conflicts.
- Released queued rows on sink interruption and drained remaining batches at scope close after a failure.

### Breaking Changes

- The stores and `SqlJournal` now require Effect's `SqlClient` service plus
  `DurableWriter` (the renamed `Database` service) instead of the bundled
  `Database` service.

### Changed

- `RunStore.get` and the `claimAndOwn` snapshot-loss check run as plain reads
  instead of write transactions.

## [0.1.0] - 2026-08-05

### Fixed

- Kept journal admission, JSON validation, persistence normalization, and
  ownership heartbeat loss in typed Effect failure/interruption channels.
- Replaced structural `_tag` probing with Schema and Effect SQL error guards.

### Added

- Added the non-blocking journal, fenced run and attempt stores, run coordinator, migrations, and content-addressed cache.
- Added migration 0002 for durable deferred completions and absolute clock deadlines.
