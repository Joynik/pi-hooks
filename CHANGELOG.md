# Changelog

## Unreleased

### Fixed

- Match background shell commands and avoid excessive wildcard matching time.
- Preserve ordinary diagnostic text when masking sensitive environment values.
- Clear unused prompt hook context before the next input.

## 0.1.0 — 2026-11-30

### Added

- Run Codex and Claude Code command hooks from Pi's global and trusted project configuration.
- Block prompts, tools, or compaction when a matching protective hook fails.
- Bound hook output and cancel timed-out process groups.
