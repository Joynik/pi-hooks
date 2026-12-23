# pi-hooks

Run Codex and Claude Code-style command hooks in [Pi](https://pi.dev/). Requires Pi 1.11.0 or newer
within the 1.x series and macOS or Linux.

## Install

After publication, install from npm with:

```sh
pi install npm:pi-command-hooks
```

For a local checkout, run `pi install /absolute/path/to/pi-hooks`. Run `mise run build` to create an
npm tarball in `dist/`. To test the tarball, replace the example version below with the version you
built. Install it into a staging directory, then register the extracted package with Pi.

```sh
stage="$(mktemp -d)"
npm install --prefix "$stage" ./dist/pi-command-hooks-0.2.0.tgz
pi install "$stage/node_modules/pi-command-hooks"
```

Keep the registered directory in place while using the package.

## Configuration

Copy [the global example](examples/global.hooks.json) to `~/.pi/agent/hooks.json`. Pi resolves the
agent directory through `getAgentDir()`. `PI_CODING_AGENT_DIR` changes that directory. Pi's
`--agent-dir` takes precedence.

Copy [the project example](examples/project.hooks.json) to `.pi/hooks.json` in the directory where
you start Pi. The extension requires Pi to trust the directory and requires explicit approval for
project hooks. A saved Pi trust decision also approves project hooks. Use `/trust` to save a
decision, then restart Pi. For one invocation, use `pi --approve --approve-project-hooks`. Project
hooks can run commands with your permissions. Review the project hook configuration before approving
it.

Reload Pi after editing the configuration. Update or remove the examples' relative `$schema` path
after copying either file.

```text
<agent-dir>/hooks.json ──────► global groups ─┐
<cwd>/.pi/hooks.json ─ trust ► project groups ┴─► match ─► run ─► apply result
```

Each file uses [schema version 1](hooks.schema.json). The root `hooks` maps event names to arrays of
groups. Set `compatibility` on each group to `claude` (the default) or `codex`. Copy a compatible
group from its source agent into this map. The extension reads only Pi's two files.

- `matcher` takes a case-sensitive JavaScript regex. Omit it, leave it empty, or use `*` to match
  all. `UserPromptSubmit` and `Stop` ignore matchers. Tool matchers accept the Pi name and known
  aliases, such as `read` and `Read`, `bash` and `Bash`, and `find` and `Glob`.
- Each group contains a `hooks` array. Each handler sets `type: "command"` and `command`. Add
  `args`, including an empty array, to execute directly. Omit it for `/bin/sh`. Set `shell: "bash"`
  for `/bin/bash`.
- `timeout` is in seconds, from 0.001 to 600. Defaults are 60 seconds, 30 for prompts, and 1.5 for
  session end. Session end has a shared three-second budget.
- Global groups run first. Within each file, group and handler order follow the arrays. Each scope
  runs identical matched handlers once per event. Execution form, mode, timeout, condition, context
  limit and failure policy count toward identity. The two scopes deduplicate independently.
  `disableAllHooks: true` disables only the file that declares it.
- Set `onFailure: "block"` on `PreToolUse`, `UserPromptSubmit` or `PreCompact` to block when a
  matching handler fails. The default, `"continue"`, reports the failure and continues. Unreadable
  JSON has no recoverable handler policies. A protective tool hook locks the arguments it approves
  against later rewrites during the same dispatch.
- `if` supports a subset of Claude tool rules, such as `Bash(git *)` and `Read(src/**)`. Complicated
  shell syntax runs the hook whenever its tool matches. Use the command itself for decisions that
  require parsing shell input precisely.

Global commands inherit Pi's environment. Project commands receive `PATH`, `HOME`, `USER`,
`LOGNAME`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE` and `TERM` when available. Set `projectEnv` in the
global file to allow more variable names. Both scopes receive `PI_PROJECT_DIR`. Claude mode also
sets `CLAUDE_PROJECT_DIR`. Explicit argv form expands these placeholders without shell parsing.
Commands run with your permissions. Project trust and environment filtering provide no filesystem
isolation.

## Compatibility

Every command receives one JSON object on stdin with `session_id`, `transcript_path`, `cwd` and
`hook_event_name`. It receives `model` when available and `permission_mode: "default"` where
applicable. The transcript uses Pi's format. Codex turn IDs and agent-specific permission state are
unavailable.

| Hook event | Pi event | Additional stdin and matching | Results |
| --- | --- | --- | --- |
| `SessionStart` | `session_start`, `session_compact` | `source` and optional `model`. Match `startup`, `resume`, `clear`, `fork`, `compact`. | Add context. Reload only reloads configuration. |
| `SessionEnd` | `session_shutdown` | Match `reason`. Codex uses `other`. Claude can also receive `clear` or `resume`. | Observation only. |
| `UserPromptSubmit` | `input` | `prompt`, before Pi expands templates. | Reject or add context. |
| `PreToolUse` | `tool_call` | Match `tool_name`. Also receives `tool_input` and `tool_use_id`. | Deny, add context or replace validated arguments. Claude can request confirmation. |
| `PostToolUse` | `tool_result` | Same tool fields plus `tool_response`. Codex receives text, including execution errors. Claude receives a Pi result object on success. | Add feedback. Codex can replace the model-visible result. |
| `PostToolUseFailure` | `tool_result` on error | Claude only. Same tool fields plus `error` and `is_interrupt`. | Add feedback. Preflight rejections and aborts without a result skip this hook. |
| `Stop` | `agent_before_settle` | `last_assistant_message` and `stop_hook_active`. | Add context or request one continuation per prompt. Aborted and failed runs skip it. |
| `PreCompact` | `session_before_compact` | Match `trigger` as `manual` or `auto`. Claude also gets `custom_instructions`. | Cancel compaction. Pi cannot apply hook-provided compaction instructions. |
| `PostCompact` | `session_compact` | Match `trigger`. Receives `compact_summary`. | Observation only. |
| `PermissionRequest`, `PermissionDenied`, `SubagentStart`, `SubagentStop`, `Notification`, `ConfigChange` | — | Pi exposes no equivalent public hook event for these source events. | Configuration reports the unsupported event. |

Claude stdin uses display aliases and adds `file_path` to `read`, `write` and `edit`. For `edit`,
`old_string` and `new_string` describe the first replacement. `file_path` follows Pi's POSIX path
normalization and filename fallbacks for `read` and `edit`. Codex uses `Bash` for `bash` and Pi
names for other tools. Use `Edit` or `edit` to match Pi edits. A Codex script that expects
`apply_patch` and its patch text needs an adapter.

Ordinary prompts use hidden context messages. If Pi starts another run during input processing, it
can queue a prompt without supplying a queue mode. On delivery, the extension appends context under
`[pi-hooks]` to the visible user message when its text still matches the original input. Pi supplies
no submission ID for this case. Template expansion, other input transformations or duplicate prompts
can prevent a unique match. The extension retains up to 64 pending texts until the run settles.

### Command output

Exit 0 with empty stdout succeeds. `SessionStart` and `UserPromptSubmit` also accept plain-text
context. An object-shaped JSON response can contain `systemMessage` or
`hookSpecificOutput.additionalContext` where supported. Use `decision: "block"`,
`hookSpecificOutput.permissionDecision: "deny"` for tools, or exit 2 to reject a supported action.
Exit 2 takes feedback from stderr or a Claude JSON blocking reason. For `Stop`, blocking asks Pi to
continue once. `continue: false` on `Stop` takes precedence over requests to continue.

In Claude mode, valid JSON can control the action when a hook exits with a code other than 0 or 2.
With `onFailure: "block"`, such an exit counts as a command failure. Codex mode also treats it as a
command failure. Use exit 0 when returning a JSON decision.

Return `hookSpecificOutput.updatedInput` to replace arguments for Pi's built-in `bash`, `read`,
`write` or `edit`. Codex also requires `permissionDecision: "allow"` in the same response. Invalid
replacements keep the previously accepted arguments. Claude `ask` requires the Pi UI; without it,
the call is denied. `allow` cannot bypass Pi or another hook. Each output stream has a 64 KiB
ceiling. Timeouts and cancellation kill the command's process group. A descendant that creates a new
process group can escape that cleanup.

The extension rejects `http`, `mcp_tool`, `prompt` and `agent` because this package executes local
commands only. Pi also rejects asynchronous execution, reawakening and PowerShell. `statusMessage`,
`commandWindows` and `suppressOutput` are accepted where applicable for portability. They have no
effect on this POSIX runner. Plugin roots, persisted hook environments and tool-specific response
replacements such as `updatedMCPToolOutput` require their source host. Claude's deferred tool calls
require its resume protocol. Pi treats Claude `PreToolUse` responses with `continue: false` as a
blocked tool call with a termination request. Pi cannot retain a deferred tool call.

References: [Pi extension API](https://docs.pi.dev/latest/extensions),
[Codex hooks](https://learn.chatgpt.com/docs/hooks),
[Claude Code hooks](https://code.claude.com/docs/en/hooks).

License: MIT.
