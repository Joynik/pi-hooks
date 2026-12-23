# Changelog

## Unreleased

## 0.3.0 — 2026-12-23

### Changed

- Require Pi 1.11.0 or newer within the 1.x series.

### Fixed

- Preserve leading `@` and Unicode spaces in file conditions and match Pi's read and edit fallbacks.
- Restore hook context for prompts queued during input processing when their text still matches.
- Treat truncated JSON decisions as errors for protective hooks.

## 0.2.0 — 2026-12-12

### Fixed

- Require explicit approval before loading project hooks, even when Pi trusts the directory by
  default.
- Match Pi's POSIX file paths in Claude hook payloads and conditions.
- Run global hooks before project hooks on tool errors across compatibility modes.
- Keep prompt hook context with its original request during overlapping submissions.
- Reject null compatibility and malformed tool conditions consistently with the configuration
  schema.

## 0.1.1 — 2026-12-02

### Fixed

- Include the GitHub repository link in the package metadata for the Pi catalog.
- Match background shell commands and avoid excessive wildcard matching time.
- Preserve ordinary diagnostic text when masking sensitive environment values.
- Clear unused prompt hook context before the next input.

## 0.1.0 — 2026-11-30

### Added

- Run Codex and Claude Code command hooks from Pi's global and trusted project configuration.
- Block prompts, tools, or compaction when a matching protective hook fails.
- Bound hook output and cancel timed-out process groups.
