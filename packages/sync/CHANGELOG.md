# @smthrs/sync

## [Unreleased]

### Fixed

- The sync client retries bootstrap reads with fewer entries when a server
  rejects a page that exceeds its byte limit.
- A new subscription keeps a caller's newer cursor even when the same client
  last delivered an earlier entry for that run.
- The sync client now reads the next bootstrap page from the last consumed
  position. Previously it could deliver the preceding page twice.

## [0.1.0] - 2026-08-05

### Added

- Added the workspace read-path sync protocol with its server, client, and
  run catalog.
- Added the shared branch protocol — presence, projection, commands, share,
  and RPCs — with authorization enforced on the server.
