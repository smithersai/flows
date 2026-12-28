# Contributing

## Verify a checkout

Use Node.js 22.19 or newer, the pnpm version in [package.json](package.json),
and jj 0.39.0 to match [CI](.github/workflows/ci.yml). From the repository root,
run the following commands.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run verify
pnpm run lint
pnpm run docs:build
```

`verify` runs the TypeScript checks, tests, builds, circular dependency checks,
browser checks, and published export checks in order. Run `pnpm run test:exports`
after `pnpm run build` to compare release targets with the files on disk.
The workspace test command disables coverage. To collect coverage, run the
individual package's coverage script where available.

## Changing a package

Workspace membership is defined in [pnpm-workspace.yaml](pnpm-workspace.yaml).
For changes to an engine package, check its `smthrs.group` and update the
[SDK exports](packages/flows/src/index.ts) and
[package guide](packages/flows/README.md) together. Run the focused export tests.

```sh
pnpm --dir packages/flows exec vitest run test/index.test.ts --coverage.enabled=false
```

A new browser or Node-only entry point also needs a row in the
[browser support guide](docs/architecture/browser-support.md) and a case in the
[bundle check](scripts/browser-check.mjs). Run `pnpm run browser` to exercise
both lists. A missing dependency fails the check even for Node-only entries.

The build graph, UI, and Rust submodule instructions in the
[prototype contributor guide](https://github.com/smithersai/flows-proto/blob/67e52446e85bbf52f425d815b082dcdc096b5125/CONTRIBUTING.md)
apply to that monorepo. This repository contains the extracted Flow runtime.

## JSDoc convention

`pnpm run lint` enforces this. The rules live in [`eslint.jsdoc.js`](eslint.jsdoc.js), which every package's `eslint.config.js` spreads in.

- **Every module gets a header** — a block above the first statement, carrying prose and `@since`. It says what the module is for and why it is shaped the way it is, not what its exports are called.
- **Every exported declaration gets prose, `@category`, and `@since`.** The prose must let a reader learn what the thing IS and when to reach for it without opening the implementation. `packages/flow/src/RetryPolicy.ts` is the bar; `packages/kernel/src/GrantStore.ts` is the canonical service-module shape and `packages/engine-store/src/internal/AttemptProbe.ts` the internal-module one.
- **One tag per line.** `@since 0.1.0 @category models` on a single line parses as one `@since` tag whose description happens to contain the word `@category`, so the second tag silently does not exist.
- **`@category` is a lowercase noun** — `models`, `constructors`, `layers`, `services`, `errors`, `schemas`, and the few narrower ones a module already uses.
- **`@since` is `0.1.0`** for new code; nothing here has shipped. Code adapted from Effect v4 keeps the `4.0.0` it was written with, because that is the release it dates from.
- **`@private` blocks drop `@category`** and need no prose — a private export belongs to no documented category. They still carry `@since`.
- **There is no `@internal` tag.** Hiding a module is done three other ways, all of which survive a reader who ignores comments: put it under `internal/`, null its entry in the package `exports` map, and mark the declaration `@private`.
- **Re-exports are not gated.** `export { x }` and `export * as Ns from "…"` document the module they point at; their prose belongs at the definition site.

The full contributor guide is [docs/pages/contributing.md](docs/pages/contributing.md), served at `/contributing` by `pnpm exec vocs dev`. It covers what each gate proves, the prose rules for docs pages, the commit conventions including the `Docs:` and `Depends-on:` trailers, and the epic plan.
