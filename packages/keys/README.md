# @smthrs/keys

`@smthrs/keys` turns structured values into stable, content-addressed flow
keys. `Key` first encodes a value with the repository's canonical JSON rules,
hashes those exact bytes with the injected SHA-256 service, and prefixes the
lowercase digest with `key1_`. The prefix versions the wire format; changing
the canonical encoding, digest algorithm, or prefix is a compatibility change
rather than an implementation detail.

The result is deterministic for canonically equal values and contains no
machine path, locale, object insertion order, or process-local state. This
package owns the key format, [`@smthrs/canonical`](../../docs/pages/api/canonical.md)
owns canonical serialization, and [`@smthrs/crypto`](../crypto/README.md)
owns the injected hashing operation. Consumers should treat keys as opaque
identifiers and should not attempt to recover the input from them.

For this revision use Node.js 22.19 or later and pnpm 11.21.0. From the
repository root, install the locked workspace and enter the package.

```sh
pnpm install --frozen-lockfile --ignore-scripts
cd packages/keys
```

This Node example uses `effect` and `@effect/platform-node`, both at
`4.0.0-rc.108`. If you move the example into a consumer, add both as
direct dependencies. The adapter is a development dependency here.

```ts
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Key } from "@smthrs/keys"
import { Effect, Schema } from "effect"

const key = Effect.runSync(
  Schema.decodeUnknownEffect(Key)({ operation: "compile", version: 1 })
    .pipe(Effect.provide(NodeCrypto.layer))
)
console.log(key) // key1_ followed by 64 lowercase hex digits
```

To read a stored key back, validate it with `Schema.toType(Key)`. Decoding with
`Key` itself always derives a new key, so it would hash the stored string and
return a different one.

```ts
import { Key } from "@smthrs/keys"
import { Schema } from "effect"

const StoredRow = Schema.Struct({ key: Schema.toType(Key) })
const row = Schema.decodeUnknownSync(StoredRow)({ key: `key1_${"a".repeat(64)}` })
console.log(row.key) // the stored key, unchanged
```

See the [keys reference](../../docs/pages/api/keys.md).
