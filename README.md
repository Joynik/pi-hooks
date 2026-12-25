# pi-command-hooks

Run a local command when [Pi](https://pi.dev/) starts, receives a prompt or uses a tool. A command
like this is called a **hook**. Use hooks to give Pi project instructions, check a file before an
edit or ask for confirmation before running a shell command.

The extension supports command hooks in Claude Code and Codex formats. It runs on macOS and Linux
with Pi 1.11.0 or later in the 1.x series.

## Install

Run this in your terminal, then restart Pi.

```sh
pi install npm:pi-command-hooks
```

## Try your first hook

Create `~/.pi/agent/hooks.json` with the following contents. If you already have this file, add the
`SessionStart` group to your existing `hooks` object.

```json
{
  "version": 1,
  "hooks": {
    "SessionStart": [
      {
        "compatibility": "claude",
        "matcher": "^startup$",
        "hooks": [
          {
            "type": "command",
            "command": "printf",
            "args": ["%s", "{\"systemMessage\":\"Hooks are working\"}"]
          }
        ]
      }
    ]
  }
}
```

Start a fresh interactive session with `pi`. Look for **Hooks are working** in a notification. The
command prints a JSON message and the extension displays it. Remove the example group when you
finish testing.

## Choose where hooks run

| Where you want the hook | File |
| --- | --- |
| Every project | `~/.pi/agent/hooks.json` |
| One project | `.pi/hooks.json` in the directory where you start Pi |

Pi runs global hooks first. Project hooks run with your permissions. Review the commands before you
approve them. Use `/trust` in Pi to save your decision, then restart Pi. To approve a project for
one session, start Pi from the project directory with this command.

```sh
pi --approve --approve-project-hooks
```

## Adapt a hook

Choose the event, then use `matcher` to select when the command runs. For example, this group asks
for confirmation before Pi uses Bash. Add it inside the top-level `hooks` object.

```json
{
  "PreToolUse": [
    {
      "compatibility": "claude",
      "matcher": "^Bash$",
      "hooks": [
        {
          "type": "command",
          "command": "printf",
          "args": ["%s", "{\"hookSpecificOutput\":{\"permissionDecision\":\"ask\"}}"]
        }
      ]
    }
  ]
}
```

Run `/reload` in Pi and ask it to run `pwd` using Bash. Pi asks you to approve the call. Without an
interactive UI, the extension denies the call.

For your own script, set `command` to its executable path and `args` to its arguments. Use
`"args": []` for a script that takes no arguments. The script receives event details as JSON on
standard input. For `PreToolUse`, exit with code `0` and empty output to continue, or write a reason
to standard error and exit with code `2` to block the call.

## Manage hooks in Pi

Run `/hooks` to see loaded hooks, project trust, and the last result and duration of each command.

| Command | What it does |
| --- | --- |
| `/hooks doctor` | Check the files and executable paths without running hooks. |
| `/hooks trace on` or `/hooks trace off` | Show which hooks ran, which were skipped and why. |
| `/hooks disable check` or `/hooks enable check` | Toggle the hook named `check` until reload or session end. |
| `/hooks changes` | List project hooks that changed at the last load. |

Use a handler's optional `id` or copy its position from `/hooks`, for example
`/hooks disable global:PreToolUse[0].hooks[0]`. The commands leave both configuration files intact.

## Troubleshooting

- **No startup notification?** Start a fresh session. `/reload` reads the files again and skips
  startup hooks. Check the agent directory if you use `--agent-dir` or `PI_CODING_AGENT_DIR`.
- **A project hook did not run?** Check the directory where you started Pi and the project's trust
  decision. Look for messages prefixed with `[pi-hooks]`.
- **Need to pause hooks?** Set `"disableAllHooks": true` at the top level of the relevant file and
  run `/reload`. This setting affects only that file.

## More examples and details

- [Hook reference](REFERENCE.md) covers events, configuration, command output and compatibility.
- [Global example](examples/global.hooks.json) adds instructions at startup in Codex mode.
- [Project example](examples/project.hooks.json) runs a check before Bash in Claude mode.
- [JSON schema](hooks.schema.json) helps your editor validate the configuration.

[MIT license](LICENSE)
