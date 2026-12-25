import { createHash, randomUUID } from "node:crypto";
import {
    accessSync,
    constants,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { feedbackFilter } from "./dispatch.js";
import { expand, hookEnvironment } from "./process.js";

const digest = (value) => createHash("sha256").update(value).digest("hex");
const label = (entry) => `${entry.scope}:${entry.position}`;

// Keep only positions and per-field fingerprints in the agent directory.
function fingerprints(entry) {
    if (entry.invalid) {
        return { invalid: digest("invalid") };
    }
    const fields = { ...entry.hook, matcher: entry.matcher?.source, compatibility: entry.mode };
    return Object.fromEntries(
        Object.entries(fields)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => [key, digest(JSON.stringify(value))]),
    );
}

function compareSettings(old, next) {
    const changes = [];
    for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
        if (!Object.hasOwn(old, key)) {
            changes.push(`added ${key}`);
        } else if (!Object.hasOwn(next, key)) {
            changes.push(`removed ${key}`);
        } else {
            const keys = new Set([...Object.keys(old[key]), ...Object.keys(next[key])]);
            const changed = [...keys].filter((field) => old[key][field] !== next[key][field]);
            if (changed.length) {
                changes.push(`changed ${key} (${changed.join(", ")})`);
            }
        }
    }
    return changes;
}

export function projectChanges(agentDir, cwd, entries, missing) {
    const dir = join(agentDir, "hooks-state");
    const file = join(dir, digest(cwd) + ".json");
    const next = Object.fromEntries(
        entries.filter((e) => e.scope === "project").map((e) => [e.position, fingerprints(e)]),
    );
    let old;
    try {
        old = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
        if (error.code !== "ENOENT") {
            throw error;
        }
    }
    const changes = old ? compareSettings(old, next) : [];
    if ((!old && !missing) || changes.length) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const temp = join(dir, randomUUID() + ".tmp");
        try {
            writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
            renameSync(temp, file);
        } catch (error) {
            if (error.code !== "EEXIST") {
                rmSync(temp, { force: true });
            }
            throw error;
        }
    }
    return changes;
}

function executable(entry, cwd, projectEnv) {
    const env = hookEnvironment(entry.scope, projectEnv, entry.mode, cwd);
    const command = expand(entry.hook.command, env);
    const folders = command.includes("/") ? [""] : (env.PATH ?? "/usr/bin:/bin").split(":");
    return folders.some((folder) => {
        try {
            const file = resolve(cwd, folder, command);
            accessSync(file, constants.X_OK);
            return statSync(file).isFile();
        } catch {
            return false;
        }
    });
}

function doctor(config, ctx, diagnostics) {
    const seen = new Set();
    const ids = new Set();
    const policies = new Map();
    for (const entry of config.entries) {
        if (entry.invalid) {
            continue;
        }
        const { hook, scope, mode, event, identity, matcher } = entry;
        const name = label(entry);
        if (hook.id && ids.has(hook.id)) {
            diagnostics.push(`${name}: ambiguous id ${hook.id}`);
        }
        ids.add(hook.id);
        if (hook.args && !executable(entry, ctx.cwd, config.projectEnv)) {
            diagnostics.push(`${name}: executable missing or not executable`);
        }
        if (!entry.enabled) {
            continue;
        }
        const key = JSON.stringify([event, matcher?.source, identity]);
        if (seen.has(key)) {
            diagnostics.push(`${name}: duplicate handler`);
        }
        seen.add(key);
        const policyKey = JSON.stringify([
            scope,
            mode,
            event,
            matcher?.source,
            hook.command,
            hook.args,
            hook.shell,
            hook.if,
        ]);
        const policy = hook.onFailure ?? "continue";
        if (policies.has(policyKey) && policies.get(policyKey) !== policy) {
            diagnostics.push(`${name}: conflicting failure policies`);
        }
        policies.set(policyKey, policy);
    }
    return diagnostics.length ? diagnostics.join("\n") : "No configuration issues found";
}

const help = "Usage: /hooks [doctor | trace [on|off] | changes | enable <id> | disable <id>]";
export function createControls(pi, inspect, syncStop) {
    let config;
    let changes = [];
    let tracing = false;
    const last = new Map();
    function recorder(ctx, eventName, filter) {
        const lines = tracing ? [] : undefined;
        function step(entry, status, ms) {
            const result =
                ms === undefined ? `skipped: ${status}` : `${status} · ${ms.toFixed(1)} ms`;
            if (ms !== undefined || status === "invalid") {
                last.set(entry, result);
            }
            lines?.push(
                `${label(entry)} ${result} · onFailure=${entry.hook.onFailure === "block" ? "block" : "continue"}`,
            );
        }
        function finish(result, signal) {
            if (!lines || !tracing) {
                return;
            }
            const decision = signal?.aborted
                ? "cancelled"
                : result.stop
                  ? "stop"
                  : result.replaceResult
                    ? "result replaced"
                    : result.blocked
                      ? "blocked"
                      : "continue";
            lines.push(`${eventName} · ${decision}`);
            notify(ctx, lines.join("\n"), filter);
        }
        return { step, finish };
    }
    function notify(ctx, text, filter = feedbackFilter(config.projectEnv)) {
        const safe = filter(text);
        if (ctx.hasUI) {
            ctx.ui.notify(`[pi-hooks] ${safe}`, "info");
        } else {
            console.error(`[pi-hooks] ${safe}`);
        }
    }
    function showStatus(ctx) {
        const lines = [
            `Project trusted: ${ctx.isProjectTrusted() ? "yes" : "no"} · Project file: ${config.projectStatus} · Trace: ${tracing ? "on" : "off"}`,
        ];
        for (const scope of ["global", "project"]) {
            const entries = config.entries.filter((e) => e.scope === scope);
            const trusted = scope === "global" || ctx.isProjectTrusted();
            const count = entries.filter((e) => e.enabled && !e.invalid && trusted).length;
            lines.push(`${scope}: ${count} active / ${entries.length} loaded`);
            if (!trusted) {
                continue;
            }
            for (const entry of entries) {
                if (entry.invalid) {
                    lines.push(label(entry) + " · invalid protective configuration");
                    continue;
                }
                const { hook } = entry;
                const state = entry.enabled ? "on" : "off";
                lines.push(
                    [
                        label(entry),
                        hook.id,
                        entry.mode,
                        state,
                        entry.matcher?.source,
                        hook.if,
                        hook.description,
                        last.get(entry),
                    ]
                        .filter(Boolean)
                        .join(" · "),
                );
            }
        }
        return lines.join("\n");
    }
    function command(args, ctx) {
        const [action, target, extra] = args.trim().split(/\s+/);
        if (extra) {
            return help;
        }
        if (!action) {
            return showStatus(ctx);
        }
        if (action === "doctor" && !target) {
            const diagnostics = [];
            const current = inspect(ctx, (msg) => diagnostics.push(msg), true);
            return `Project trusted: ${ctx.isProjectTrusted() ? "yes" : "no"} · Project file: ${current.projectStatus}\n${doctor(current, ctx, diagnostics)}`;
        }
        if (action === "changes" && !target) {
            if (!ctx.isProjectTrusted()) {
                return "Project not trusted";
            }
            return changes.join("\n") || "No project changes detected";
        }
        if (action === "trace" && (!target || ["on", "off"].includes(target))) {
            tracing = target ? target === "on" : !tracing;
            return `Trace ${tracing ? "on" : "off"}`;
        }
        if (["enable", "disable"].includes(action) && target) {
            const matches = config.entries.filter((e) => e.id === target || label(e) === target);
            if (matches.length !== 1) {
                return matches.length
                    ? "Ambiguous id. Use scope:position from /hooks"
                    : "Unknown hook";
            }
            const [entry] = matches;
            if (entry.invalid || (entry.scope === "project" && !ctx.isProjectTrusted())) {
                return "Cannot toggle an invalid or untrusted hook";
            }
            entry.enabled = action === "enable";
            if (entry.event === "Stop") {
                syncStop();
            }
            return `${label(entry)} ${entry.enabled ? "enabled" : "disabled"} until reload or session end`;
        }
        return help;
    }
    pi.registerCommand?.("hooks", {
        description: "Inspect, check, trace or toggle command hooks",
        handler: async (args, ctx) => notify(ctx, command(args, ctx)),
    });
    return {
        reset(current, diff) {
            config = current;
            changes = diff;
            tracing = false;
            last.clear();
        },
        recorder,
    };
}
