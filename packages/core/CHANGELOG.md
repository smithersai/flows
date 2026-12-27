# Changelog

## [Unreleased]

### Added

- Added the Schema-first `Flow` and pipeable `Node` builders, placement and
  effect annotations, markdown lowering, graph introspection, and digest-free
  key-material handoff.

### Fixed

- The synchronous Digest service now reports unsupported algorithms as typed argument errors.
- Ordered work inside continuations and prevented lane merges from creating dependency cycles.
- Preserved planned references and collection inputs, checked callee effects against the caller and rejected attempts to enumerate symbolic results.

- Replaced the provisional `skill_parser_not_implemented` failure with complete
  Agent Skills YAML parsing. Callers now receive the stable
  `skill_missing_frontmatter`, `skill_invalid_frontmatter`,
  `skill_missing_name`, and `skill_missing_description` error codes.
