import { Option } from "effect"
import * as C from "../src/Capability.ts"
import * as P from "../src/Permission.ts"

export const actions: ReadonlyArray<C.Action> = [
  "fs:read",
  "fs:write",
  "net:get",
  "net:post",
  "proc:spawn",
  "model:call",
  "jj:status",
  "jj:diff",
  "jj:snapshot",
  "jj:restore",
  "jj:workspace-add",
  "jj:workspace-forget"
]
export const pattern = (action: C.PatternAction, resource: string) => new C.CapabilityPattern({ action, resource })
export const rule = (effect: P.RuleEffect, action: C.PatternAction = "fs:read", resource = "**") =>
  new P.Rule({ effect, pattern: pattern(action, resource) })
export const read = C.make("fs:read", "docs/readme.md")
export const request = (options: Partial<Parameters<typeof P.permissionRequired>[0]> = {}) =>
  P.permissionRequired({ requestId: "review-47", capability: read, tier: "sealed", ...options })
export const projected = (error: P.PermissionError, pathOrDescriptor?: string | number) =>
  P.toPlatformError({ module: "FileSystem", method: "readFile", pathOrDescriptor, error })
export const restored = (error: P.PermissionError) => Option.getOrThrow(P.fromPlatformError(projected(error)))
