---
description: "What the repository proves about its own public surface, which files prove it, and where the gaps are."
---

# Public API tests

What the repository proves about its own public surface, which files prove it, and where the gaps are. Use this page when you change an API and need to know which suite you have just made responsible for the change.

## The gate

The workspace command `pnpm test` runs Vitest with coverage disabled. For
a package coverage report, run its full suite with coverage enabled. For
example, `pnpm --dir packages/flows run coverage --run` applies the
thresholds in [the SDK configuration](https://github.com/smithersai/flows/blob/main/packages/flows/vitest.config.ts)
to all SDK source files. A focused run with only one test file can miss those
thresholds even when its assertions pass.

| Gate | Command |
| --- | --- |
| typecheck | `pnpm run check` |
| unit and integration tests | `pnpm test` |
| lint and formatting | `pnpm run lint` |
| import cycles | `pnpm run circular` |
| browser and Node entry contract | `pnpm run browser` |
| [durable examples](/examples) | `pnpm --dir packages/flows exec vitest run test/NodeRuntime.test.ts test/e2e-authoring.test.ts --coverage.enabled=false` |

## Required non-mocked cases

These are the behaviors that have to be exercised against real implementations, because a double would prove nothing about them.

| Behavior | Why a mock cannot prove it | Where it runs |
| --- | --- | --- |
| Transactional commit of state plus lifecycle entry | the guarantee is a property of the SQL transaction | `engine-store/test/WalAtomicity.test.ts` over real SQLite |
| Crash at an interstitial, then restart | a double cannot lose a partial write | `WalAtomicity.test.ts`, `journal/test/Notifying.test.ts` |
| Claim, activate, heartbeat, steal | the compare-and-swap is the database's | `run-store/test/RunStore.test.ts`, `engine-store/test/Ownership.test.ts` |
| Hard-killed owner reclaim | needs the real stale-running sweep | `engine-store/test/HardKillReclaim.test.ts`, `StaleRunningAttempt.test.ts` |
| Cross-connection write races | a single in-process double serializes by accident | `database/test/DatabaseWriteContract.test.ts`, `NodeDatabaseConcurrentOpen.test.ts`, `engine-store/test/CycleDetectionSql.test.ts` |
| Durable schema | DDL and database invariants | `journal/test/Migrations.test.ts` |
| Retry budget across process death | needs persisted attempt rows | `engine-store/test/RetryOrigin.test.ts`, `RetryExpiration.test.ts` |
| Cache admission gating | needs real boundary evidence | `engine-store/test/CacheRecordGating.test.ts`, `CacheAdmissionSerialization.test.ts`, `CacheHitReadSetVerification.test.ts` |
| Cross-run cache replay | A second run with matching inputs restores a deleted output with just one execution across both runs. Without the workspace sandbox the same filesystem boundary produces no shared entry. | [SandboxedAction.test.ts](https://github.com/smithersai/flows/blob/main/packages/engine-store/test/SandboxedAction.test.ts) |
| Replay from persisted attempts | the point is that nothing is in memory | `engine-store/test/Replay.test.ts`, `engine/test/DurableAttemptResume.test.ts` |
| Host adapters against the real machine | a stubbed spawner proves nothing about spawning | `platform-node/test/contract/NodeHost.contract.test.ts`, `jj/test/NodeJj.test.ts` |
| Sync catch-up and follow | needs a real server, client, and journal | `sync/test/Server.test.ts`, `Client.test.ts`, `TransportFaults.test.ts` |
| Rewind archive and truncate | atomicity again | `time-travel/test/Truncation.test.ts`, `Rewind.test.ts`, `RewindRollback.test.ts` |
| Browser entry resolution | only a bundler can answer it | `scripts/browser-check.mjs`, `kernel/test/BrowserBundle.test.ts`, `time-travel/test/BrowserBundle.test.ts` |
| [Durable examples](/examples) | verifies recovery and loop replay against SQLite | `flows/test/NodeRuntime.test.ts`, `flows/test/e2e-authoring.test.ts` |

## Selected package coverage

| Package | Notable coverage |
| --- | --- |
| `@smthrs/platform-node` | the shared contract suite (`@smthrs/kernel/test/contract`) against the Node bundle, once with explicit expectations and once taking every default |
| `@smthrs/platform-bun` | the shared host contract against the Node fallback under Vitest |
| `@smthrs/platform-browser` | the `BrowserHost` contract, filesystem operations and streaming, the just-bash spawner, and the aggregate layer |
| `@smthrs/jj` | the contract and its no-op, the jj CLI against a real repository, error classification against a scripted binary, and the Bun and browser layers |
| `@smthrs/sandbox` | provider adaptation and cancellation, the scripted test provider, and the deadline-bounded health probe |
| `@smthrs/journal` | durable and lossy admission, fencing, transactions, retention, redaction, projections, migrations |
| `@smthrs/run-store` | run and attempt stores, ownership arbitration, run metadata, migrations |
| `@smthrs/step-cache` | cache admission, eviction, provenance, migrations |
| `@smthrs/database` | the write-serialization contract, concurrent open, artifact shape |
| `@smthrs/kernel` | capability parsing, matching, subsumption, tiers, ambient sets, grants and their journal persistence, every decorated service |
| `@smthrs/canonical` | RFC 8785 vectors, malformed Unicode, boundary values, and large values |
| `@smthrs/crypto` | injected SHA-256, digest validation, platform failures, and irreversibility |
| `@smthrs/keys` | canonical flow keys and rejected inputs |
| `@smthrs/plan` | the step-key compiler and its collision cases, plan compilation, conflict annotation and append, the append-only store, the node AST, planned-value refusals, build refusals |
| `@smthrs/artifacts` | the store contract, the memory and filesystem implementations, the combined tier, and the remote client |
| `@smthrs/flow` | flow definitions, execution ids, results, suspension, action combinators and retry pinning, deferreds, clocks, queues, retry policy data, step identity |
| `@smthrs/engine` | action identity and keys, ordinal stability, keyless concurrency, tiers, durable attempt resume, the memory engine, retry decisions, proxies |
| `@smthrs/engine-store` | the durability matrix: ownership, adoption, sweeps, parking, cancellation, cycles, attempt persistence, cache admission, boundaries, WAL atomicity, fault matrix |
| `@smthrs/sync` | protocol, server paging and workspace merge, client cursors and gaps, transport faults, branch commands, presence, share, projection, convergence |
| `@smthrs/time-travel` | the `TimeTravel` service surface, replay, fork and its lineage, rewind with claims, concurrency and rollback, truncation, compensation, recovery, both stores |
| `@smthrs/flows` | public exports, planning, durable execution and recovery |

## Explicit gaps

These are known and unclosed. None of them is covered by an existing suite.

| Gap | Consequence |
| --- | --- |
| No Postgres or PGlite backend, so the write contract runs on SQLite only | dialect parity is asserted by classification code, not by execution |
| No automatic time-travel record creation from ordinary execution | the protocols are tested against records the suites write by hand |
| No cross-process event-driven wake | `EventDrivenWake.test.ts` proves the in-process `WakeBus` resumes a waiting caller without a poll tick; wake across processes is still covered through polling and sweeps only |
| No multi-process ownership test spanning real operating-system processes | takeover is covered in-process with injected liveness evidence |
| No Cloudflare or Vercel engine-store deployment | the hosted adapters live in a separate repository and are not gated here |
| No compaction under a live cross-process follower | `JournalCompaction.test.ts` proves checkpoint/compact atomicity, the reader gate, and the typed `compacted` resync signal in-process; a follower in another OS process is not exercised |

## Adding a test

Match the package's existing style: real SQLite through `TestJournal.layer()`, `TestStores.layer()`, or `TestDatabase.layer` rather than a fake store, `Notifying.wrap` for crash and fence-loss injection, and the host contract suite rather than a new bespoke adapter assertion.

:::warning
Both `pnpm test` and `pnpm run verify` disable coverage for the workspace test run. Run the package’s full coverage suite to enforce its configured thresholds, for example `pnpm --dir packages/flows run coverage --run`.
:::
