# @smthrs/capability

## [Unreleased]

### Fixed

- Published CommonJS entry points now select CommonJS declarations for the
  root and both subpaths. ESM imports continue to use the ESM declarations.
- Permission error descriptions escape line breaks while preserving structured
  errors and the capability text used in durable keys.

## 0.1.0

- Extracted `Capability` and `Permission` from `@smthrs/kernel` into a leaf
  package so a protected Host service (`@smthrs/jj`) can name the permission
  failures its guarded interface declares without depending on the kernel that
  guards it.
- Added `Permission.PermissionError`, `Permission.toPlatformError`, and
  `Permission.fromPlatformError` for the Effect-owned services whose tags fix
  their error channel to `PlatformError`.
