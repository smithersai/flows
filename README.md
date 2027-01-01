# Smithers Flows

Smithers Flows is an Effect-based SDK and durable runtime for typed workflows.
It records side effects in a journal, resumes interrupted executions, protects
state with fenced ownership, and gives each step a content-addressed identity.

This repository is the cohesive Flow runtime extracted from the original
prototype monorepo. Build tools, file-framework packages, agents, and
applications intentionally remain outside it.

## Install

The [Smithers monorepo](https://github.com/smithersai/smithers/tree/main/packages/smithers/flows)
publishes the npm SDK. In a new project with Node.js 22.19 or newer, install
the SDK, its Node adapter and the Effect version they support together.

```sh
pnpm add --save-exact @smthrs/platform-node@1.0.0-rc.31 @smthrs/flows@1.0.0-rc.31 effect@4.1.1
```

Try [Change a flow and keep the work](https://github.com/smithersai/smithers/blob/8fcd736712933c738ad38033672e5ccb4725e314/packages/smithers/flows/docs/guides/change-a-flow-and-keep-the-work.md).
After creating the two example files, run `node fix.ts --plan`. You should see
`2 steps planned. Nothing has run.`

If pnpm reports an unmet Effect peer, check all three versions above.
The `effect@4.0.0-rc.108` pin belongs to [this checkout](#development).

`@smthrs/canonical` is maintained in its own
[repository](https://github.com/smithersai/effect-cannonical) and is consumed as an
external dependency; there is no workspace copy here.

## Workspace packages

- SDK: `@smthrs/flow`, `@smthrs/flows`, `@smthrs/engine`
- durable runtime: `@smthrs/engine-store`, `@smthrs/database`,
  `@smthrs/journal`, `@smthrs/run-store`, `@smthrs/step-cache`,
  `@smthrs/time-travel`, `@smthrs/sync`, `@smthrs/plan`
- identity and artifacts: `@smthrs/crypto`, `@smthrs/keys`,
  `@smthrs/artifacts`
- host boundaries: `@smthrs/capability`, `@smthrs/kernel`, `@smthrs/jj`,
  `@smthrs/sandbox`
- platforms: `@smthrs/platform-node`, `@smthrs/platform-bun`,
  `@smthrs/platform-browser`
- support: `@smthrs/core`, `@smthrs/observability`, `@smthrs/testing`

## Development

```sh
pnpm install --frozen-lockfile
pnpm run verify
```

CI type-checks, tests, builds, and checks circular dependencies for every
package. npm publishing is intentionally not part of this repository's CI.

## Tested behavior

A cache gateway can include a nested path and a custom port. The [protocol tests](packages/artifacts/test/CacheProtocol.test.ts) check that requests preserve the configured prefix. The [inventory tests](packages/artifacts/test/ArtifactSweep.test.ts) check that a store with no published artifacts reports an empty inventory.

Run the linked tests from the repository root after installing dependencies.

```sh
pnpm --dir packages/artifacts exec vitest run --maxWorkers=1 --coverage.enabled=false test/ArtifactSweep.test.ts test/Artifacts.test.ts test/CacheProtocol.test.ts
```

If you change a linked test, update this page in the same change. [How Smithers checks the links](https://github.com/smithersai/action/blob/2c1ef951d3fdb397325333f7c3a26429e5a315af/docs/impact.md)
