# @smthrs/capability

Capability values and permission failures — the leaf vocabulary of the `flows`
permission kernel.

This package holds **only** the words, never the enforcement. `@smthrs/kernel`
owns the `GrantStore`, the decorating layers, and the journal; this package owns
the `Capability` value, its wildcard `CapabilityPattern`, the effect tiers, and
the three typed failures a guarded Host call can add:

| Module       | Contents                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Capability` | `Capability`, `CapabilityPattern`, `Action`, `matches`, `subsumes`, `tierOf`, `EffectTier`.                                                      |
| `Permission` | `PermissionRequired`, `PermissionDenied`, `GrantStoreError`, the `PermissionError` union, `Rule`/`evaluate`, `PlatformError` projection helpers. |

## Why it is its own package

A protected Host service declares permission failures in **its own** interface —
`@smthrs/jj`'s `Jj` fails with `JjError | PermissionError`, not with a widened
copy of itself minted by the kernel. That would make `@smthrs/jj` depend on
`@smthrs/kernel`, which already depends on `@smthrs/jj`. Both depend on this
leaf instead, and it depends on nothing but `effect`, so the browser bundle is
unaffected.

Schema ids (`@smthrs/capability/Capability`, `@smthrs/capability/PermissionDenied`, …)
are digested into step keys and round-trip through the grant journal, so
renaming one invalidates recorded runs.

## Using the published package

With Node.js 22.19 or newer, import the namespaces from the package root
or use the `/Capability` and `/Permission` subpaths. The published package
selects declarations for both ESM and CommonJS consumers, including TypeScript
projects that use `module: "node16"`.

```ts
import { Capability, Permission } from "@smthrs/capability"

const request = Capability.make("fs:read", "first\nsecond")
const denied = Permission.permissionDenied(request, "unavailable")
console.log(Permission.formatError(denied))
// permission_denied: fs:read:first\nsecond: unavailable
```

`Permission.formatError` escapes line breaks for display. Use the structured
error fields to recover the original text. `Permission.toPlatformError` keeps
that error in the cause, and `Capability.format` still preserves the exact
resource text.
