import { isDeepStrictEqual } from "node:util";

import { hookEnvironment, runCommand } from "./process.js";
import { interpret, matchesIf, replacement, toolPayload, toolSubjects } from "./protocol.js";

// eslint-disable-next-line no-control-regex -- Remove terminal control codes before masking.
const clean = (text) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const secretKey = /(?:^|_)(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(?:_|$)/i;

export function feedbackFilter(projectEnv) {
    let secrets;
    return (value, limit = 10000) => {
        if (!value) {
            return value;
        }
        if (!secrets) {
            const allowed = new Set(projectEnv);
            const values = new Set();
            for (const [key, raw] of Object.entries(process.env)) {
                if (!raw || !(allowed.has(key) || (raw.length >= 8 && secretKey.test(key)))) {
                    continue;
                }
                // Streams are trimmed before parsing. JSON strings can still have outer whitespace.
                const secret = clean(raw);
                if (secret) {
                    values.add(secret);
                    values.add(JSON.stringify(raw).slice(1, -1));
                }
                if (secret.trim()) {
                    values.add(secret.trim());
                    values.add(JSON.stringify(secret.trim()).slice(1, -1));
                }
            }
            secrets = [...values].toSorted((a, b) => b.length - a.length);
        }
        let text = clean(value);
        // The sentinel cannot occur in cleaned input or secrets. Never re-mask a replacement.
        for (const secret of secrets) {
            text = text.replaceAll(secret, "\0");
        }
        return text.replaceAll("\0", "[redacted]").slice(0, limit);
    };
}

function buildInput(ctx, { event, mode }, fields, tool, payload) {
    return JSON.stringify({
        session_id: ctx.sessionManager.getSessionId(),
        transcript_path: ctx.sessionManager.getSessionFile() ?? (mode === "codex" ? null : ""),
        cwd: ctx.cwd,
        hook_event_name: event,
        ...(ctx.model?.id ? { model: ctx.model.id } : {}),
        ...(mode === "claude" || !["PreCompact", "PostCompact", "SessionEnd"].includes(event)
            ? { permission_mode: "default" }
            : {}),
        ...(typeof fields === "function" ? fields(mode) : fields),
        ...(payload
            ? { tool_name: payload.tool, tool_input: payload.input, tool_use_id: tool.id }
            : {}),
    });
}

function select(entry, ctx, subjects, state) {
    if (!entry.enabled) {
        return "disabled";
    }
    if (entry.scope === "project" && !ctx.isProjectTrusted()) {
        return "untrusted";
    }
    if (entry.matcher && !subjects.some((name) => entry.matcher.test(name))) {
        return "matcher";
    }
    if (entry.conditionTool && !subjects.includes(entry.conditionTool)) {
        return "tool";
    }
    if (state.seen.has(entry.identity)) {
        return "duplicate";
    }
}

async function executeHandler(entry, ctx, options, payload, state) {
    const { mode, scope, hook, event } = entry;
    const { fields, tool, signal, deadline } = options;
    const resolvedPath = mode === "claude" ? payload?.input.file_path : undefined;
    let cached = state.inputs.get(mode);
    if (!cached || cached.resolvedPath !== resolvedPath) {
        try {
            cached = { resolvedPath, text: buildInput(ctx, entry, fields, tool, payload) };
            state.inputs.set(mode, cached);
        } catch {
            return { error: "could not encode hook input" };
        }
    }
    const timeout =
        deadline === undefined
            ? entry.timeout
            : Math.min(entry.timeout, (deadline - performance.now()) / 1000);
    if (timeout <= 0) {
        return { error: "event budget exhausted" };
    }
    const result = await runCommand(hook, {
        cwd: ctx.cwd,
        env: hookEnvironment(scope, state.projectEnv, mode, ctx.cwd),
        input: cached.text,
        timeout,
        signal,
    });
    return interpret(event, mode, result, hook.onFailure);
}

function applyDecision(entry, outcome, state) {
    const { event, mode, hook } = entry;
    const { aggregate, feedback } = state;
    if (outcome.context) {
        const context = feedback(outcome.context).slice(0, hook.additionalContextLimit ?? 10000);
        if (context.trim()) {
            if (event === "Stop" && mode === "claude") {
                aggregate.continueForContext = true;
            }
            aggregate.contexts.push(context);
        }
    }
    if (outcome.block) {
        aggregate.blocked ??= feedback(outcome.block).trim() || "Hook rejected the action";
    }
    if (outcome.stop) {
        aggregate.stop ??= feedback(outcome.stop).trim() || "Hook requested a stop";
    }
    if (event === "PostToolUse" && mode === "codex" && (outcome.block || outcome.stop)) {
        aggregate.replaceResult = true;
    }
}

function applyReplacement(pi, tool, mode, updated, state) {
    const shipped = pi
        .getAllTools()
        .some(
            ({ name, sourceInfo }) =>
                name === tool.name &&
                sourceInfo?.source === "builtin" &&
                sourceInfo.path === `builtin:${name}`,
        );
    const next = shipped ? replacement(tool.name, mode, updated) : undefined;
    if (!next) {
        return "unsupported or invalid replacement arguments";
    }
    if (state.locked && !isDeepStrictEqual(next, tool.input)) {
        return "replacement would change arguments already checked by a protective hook";
    }
    tool.input = next;
    state.inputs.clear();
}

async function confirmInput(ctx, tool, reason, signal, feedback) {
    if (!ctx.hasUI || signal?.aborted) {
        return false;
    }
    const args = JSON.stringify(tool.input);
    const approved = await ctx.ui.confirm(
        `Allow ${tool.name}?`,
        `${feedback(reason)}\n\nArguments: ${feedback(args, Infinity)}`,
        { signal },
    );
    return approved && !signal?.aborted;
}

export async function dispatch(pi, config, eventName, ctx, options, report, controls) {
    const { subject, tool, signal, deadline, toolError } = options;
    const aggregate = {
        contexts: [],
        blocked: undefined,
        stop: undefined,
        replaceResult: false,
        continueForContext: false,
    };
    const entries = config?.forEvent(eventName, toolError);
    if (!entries?.length) {
        return aggregate;
    }
    const feedback = feedbackFilter(config.projectEnv);
    const record = controls.recorder(ctx, eventName, feedback);
    const state = {
        aggregate,
        feedback,
        locked: false,
        inputs: new Map(),
        seen: new Set(),
        projectEnv: config.projectEnv,
    };
    const names = tool && toolSubjects(tool.name);
    for (const entry of entries) {
        const { event, hook, mode, location } = entry;
        if (deadline !== undefined && performance.now() >= deadline) {
            report(ctx, `${location}: ${eventName} budget exhausted`);
            break;
        }
        const subjects = names ?? (subject ? [subject(mode)] : []);
        const skip = select(entry, ctx, subjects, state);
        if (skip) {
            record.step(entry, skip);
            continue;
        }
        const protective = event === "PreToolUse" && hook.onFailure === "block";
        const fail = (error) => {
            const details = `${location}: ${error}`;
            report(ctx, details);
            if (hook.onFailure === "block") {
                aggregate.blocked ??= details;
            }
        };
        if (entry.invalid) {
            fail("invalid protective configuration");
            record.step(entry, "invalid");
            break;
        }
        const payload = tool && toolPayload(mode, tool.name, tool.input, ctx.cwd, names);
        if (hook.if && !matchesIf(hook.if, subjects, payload.input, ctx.cwd)) {
            // A later rewrite could change matching arguments, but never the tool name.
            if (protective) {
                state.locked = true;
            }
            record.step(entry, "condition");
            continue;
        }
        state.seen.add(entry.identity);
        const started = performance.now();
        // eslint-disable-next-line no-await-in-loop -- Commands observe prior rewrites in configuration order.
        const outcome = await executeHandler(entry, ctx, options, payload, state);
        const duration = performance.now() - started;
        if (outcome.error) {
            record.step(entry, signal?.aborted ? "cancelled" : "failed", duration);
            fail(outcome.error);
            if (aggregate.blocked || signal?.aborted) {
                break;
            }
            continue;
        }
        if (outcome.notice) {
            report(
                ctx,
                `${location}: ${ctx.hasUI ? feedback(outcome.notice) : "hook supplied a system message"}`,
            );
        }
        applyDecision(entry, outcome, state);
        if (event === "PreToolUse" && (aggregate.stop || aggregate.blocked)) {
            record.step(entry, "denied", duration);
            break;
        }
        let status = outcome.block ? "block" : outcome.stop ? "stop" : "ok";
        if (outcome.updatedInput) {
            const error = applyReplacement(pi, tool, mode, outcome.updatedInput, state);
            if (error) {
                status = "invalid replacement";
                fail(error);
                if (aggregate.blocked) {
                    record.step(entry, status, duration);
                    break;
                }
            } else {
                status = "rewritten";
            }
        }
        if (outcome.ask) {
            // eslint-disable-next-line no-await-in-loop -- Ask about the validated arguments, then lock them.
            if (!(await confirmInput(ctx, tool, outcome.ask, signal, feedback))) {
                aggregate.blocked = "Tool call was not approved";
                record.step(entry, "denied", duration);
                break;
            }
            state.locked = true;
            status = "approved";
        }
        if (protective) {
            state.locked = true;
        }
        record.step(entry, status, duration);
    }
    record.finish(aggregate, signal);
    return aggregate;
}
