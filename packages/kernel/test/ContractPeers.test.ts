/**
 * The shared contract suite needs both test packages in strict consumer installs.
 * Applications using the runtime alone should not have to install either one.
 *
 * @since 0.1.0
 */
import { expect, it } from "vitest"
import manifest from "../package.json" with { type: "json" }

it.each(["@effect/vitest", "vitest"] as const)("declares %s as an optional contract peer", (peer) => {
  expect(manifest.peerDependencies[peer]).toBe(manifest.devDependencies[peer])
  expect(manifest.peerDependenciesMeta[peer].optional).toBe(true)
  expect(manifest.dependencies).not.toHaveProperty(peer)
})
