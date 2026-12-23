import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { loadConfig } from "./config.js";
import { hookEnvironment, runCommand } from "./process.js";
import { interpret, matchesIf, replacement, toolPayload, toolSubjects } from "./protocol.js";

const customType = "pi-hooks";
const message = (content) => ({ customType, content, display: false });
const defaultTimeout = (event) =>
    event === "SessionEnd" ? 1.5 : event === "UserPromptSubmit" ? 30 : 60;
const compactTrigger = (event) => (event.reason === "manual" ? "manual" : "auto");
const endReasons = new Map([
    ["new", "clear"],
    ["resume", "resume"],
    ["fork", "resume"],
]);

function report(ctx, diagnostic) {
    const line = `[pi-hooks] ${diagnostic}`;
    if (ctx.hasUI) {
        ctx.ui.notify(line, "warning");
    } else {
        console.error(line);
    }
}

function safeFeedback(value, projectEnv) {
    if (!value) {
        return value;
    }
    let text = value;
    const sensitive = Object.entries(process.env)
        .filter(
            ([key, secret]) =>
                secret &&
                (projectEnv.includes(key) ||
                    (secret.length >= 8 &&
                        /(?:^|_)(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(?:_|$)/i.test(
                            key,
                        ))),
        )
        .map(([, secret]) => secret)
        .toSorted((first, second) => second.length - first.length);
    for (const secret of sensitive) {
        text = text.replaceAll(secret, () => "[redacted]");
    }
    // eslint-disable-next-line no-control-regex -- Strip terminal control sequences from hook messages.
    return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").slice(0, 10_000);
}

function toolData(event) {
    return { name: event.toolName, id: event.toolCallId, input: event.input };
}

// Session wiring and context delivery adapted from @cheetahbyte/pi-hooks.
export function registerHooks(pi, { getAgentDir, projectDir, approveProjectHooks }) {
    let config;
    let pending = [];
    let pendingPrompt = new WeakMap();
    const queueCandidates = new Map();
    let startingUser = false;
    let continued = false;
    const preContext = new Map();

    /**
     * @param {string} eventName
     * @param {import("@earendil-works/pi-coding-agent").ExtensionContext} ctx
     * @param {{fields?: Record<string, unknown> | ((mode: string) => Record<string, unknown>),
     * subject?: (mode: string) => string, tool?: ReturnType<typeof toolData>,
     * signal?: AbortSignal, deadline?: number, toolError?: boolean}} [options]
     */
    async function fire(
        eventName,
        ctx,
        { fields = {}, subject, tool, signal, deadline, toolError } = {},
    ) {
        const aggregate = {
            contexts: [],
            blocked: undefined,
            stop: undefined,
            replaceResult: false,
            continueForContext: false,
        };
        const seen = new Set();
        const inputs = new Map();
        const projectEnv = config?.projectEnv ?? [];
        const feedback = (value) => safeFeedback(value, projectEnv);
        const names = tool && toolSubjects(tool.name);
        let inputProtected = false;
        for (const entry of config?.forEvent(eventName, toolError) ?? []) {
            if (entry.scope === "project" && !ctx.isProjectTrusted()) {
                continue;
            }
            if (deadline !== undefined && performance.now() >= deadline) {
                report(ctx, `${entry.location}: session shutdown budget exhausted`);
                break;
            }
            const { event, hook, mode, scope, location } = entry;
            const subjects = names ?? (subject ? [subject(mode)] : []);
            if (entry.matcher && !subjects.some((name) => entry.matcher.test(name))) {
                continue;
            }
            const payload = tool && toolPayload(mode, tool.name, tool.input, ctx.cwd, names);
            if (
                !entry.invalid &&
                hook.if &&
                !matchesIf(hook.if, subjects, payload.input, ctx.cwd)
            ) {
                // A later rewrite must not introduce an input the earlier policy would match.
                if (event === "PreToolUse" && hook.onFailure === "block") {
                    inputProtected = true;
                }
                continue;
            }
            const key = JSON.stringify([
                scope,
                mode,
                hook.command,
                hook.args,
                hook.shell ?? null,
                hook.timeout ?? defaultTimeout(event),
                hook.onFailure ?? "continue",
                hook.if,
                hook.additionalContextLimit,
                entry.invalid ? location : null,
            ]);
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);

            const fail = (error) => {
                const details = `${location}: ${error}`;
                report(ctx, details);
                if (hook.onFailure === "block") {
                    aggregate.blocked ??= details;
                }
            };
            if (entry.invalid) {
                fail("invalid protective configuration");
                break;
            }
            const resolvedPath = mode === "claude" ? payload?.input.file_path : undefined;
            let cached = inputs.get(mode);
            if (!cached || cached.resolvedPath !== resolvedPath) {
                try {
                    cached = {
                        resolvedPath,
                        text: JSON.stringify({
                            session_id: ctx.sessionManager.getSessionId(),
                            transcript_path:
                                ctx.sessionManager.getSessionFile() ??
                                (mode === "codex" ? null : ""),
                            cwd: ctx.cwd,
                            hook_event_name: event,
                            ...(ctx.model?.id ? { model: ctx.model.id } : {}),
                            ...(mode === "claude" ||
                            !["PreCompact", "PostCompact", "SessionEnd"].includes(event)
                                ? { permission_mode: "default" }
                                : {}),
                            ...(typeof fields === "function" ? fields(mode) : fields),
                            ...(payload
                                ? {
                                      tool_name: payload.tool,
                                      tool_input: payload.input,
                                      tool_use_id: tool.id,
                                  }
                                : {}),
                        }),
                    };
                    inputs.set(mode, cached);
                } catch {
                    fail("could not encode hook input");
                    if (aggregate.blocked) {
                        break;
                    }
                    continue;
                }
            }

            const requested = hook.timeout ?? defaultTimeout(event);
            const timeout =
                deadline === undefined
                    ? requested
                    : Math.min(requested, (deadline - performance.now()) / 1_000);
            // eslint-disable-next-line no-await-in-loop -- Hooks run in configuration order.
            const result = await runCommand(hook, {
                cwd: ctx.cwd,
                env: hookEnvironment(scope, projectEnv, mode, ctx.cwd),
                input: cached.text,
                timeout,
                signal,
            });
            const outcome = interpret(event, mode, result, hook.onFailure);
            if (outcome.error) {
                fail(outcome.error);
                if (aggregate.blocked || result.kind === "cancelled") {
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
            if (outcome.context) {
                if (event === "Stop" && mode === "claude") {
                    aggregate.continueForContext = true;
                }
                aggregate.contexts.push(
                    feedback(outcome.context).slice(
                        0,
                        Math.min(10_000, hook.additionalContextLimit ?? 10_000),
                    ),
                );
            }
            aggregate.blocked ??= outcome.block
                ? feedback(outcome.block).trim() || "Hook rejected the action"
                : undefined;
            aggregate.stop ??= outcome.stop
                ? feedback(outcome.stop).trim() || "Hook requested a stop"
                : undefined;
            if (event === "PostToolUse" && mode === "codex" && (outcome.block || outcome.stop)) {
                aggregate.replaceResult = true;
            }

            if (event === "PreToolUse" && (aggregate.stop || aggregate.blocked)) {
                break;
            }
            if (
                outcome.ask &&
                !(
                    ctx.hasUI &&
                    // eslint-disable-next-line no-await-in-loop -- Confirm this policy before proceeding.
                    (await ctx.ui.confirm(`Allow ${tool.name}?`, feedback(outcome.ask)))
                )
            ) {
                aggregate.blocked = "Tool call was not approved";
                break;
            }
            if (outcome.updatedInput) {
                const shipped = pi
                    .getAllTools()
                    .some(
                        ({ name, sourceInfo }) =>
                            name === tool.name &&
                            sourceInfo?.source === "builtin" &&
                            sourceInfo.path === `builtin:${name}`,
                    );
                const next = shipped
                    ? replacement(tool.name, mode, outcome.updatedInput)
                    : undefined;
                if (!next) {
                    fail("unsupported or invalid replacement arguments");
                    if (aggregate.blocked) {
                        break;
                    }
                } else if (inputProtected && !isDeepStrictEqual(next, tool.input)) {
                    fail("replacement would change arguments already checked by a protective hook");
                    if (aggregate.blocked) {
                        break;
                    }
                } else {
                    tool.input = next;
                    inputs.clear();
                }
            }
            if (event === "PreToolUse" && hook.onFailure === "block") {
                inputProtected = true;
            }
        }
        return aggregate;
    }

    async function start(source, ctx) {
        const result = await fire("SessionStart", ctx, {
            fields: { source },
            subject: () => source,
        });
        if (source === "compact" && !ctx.isIdle() && result.contexts.length) {
            pi.sendMessage(message(result.contexts.join("\n\n")), { deliverAs: "steer" });
        } else {
            pending.push(...result.contexts);
        }
    }

    pi.on("session_start", async (event, ctx) => {
        const agentDir = getAgentDir();
        const projectFile = join(ctx.cwd, projectDir, "hooks.json");
        let trusted = false;
        if (ctx.isProjectTrusted() && existsSync(projectFile)) {
            try {
                trusted = approveProjectHooks(ctx.cwd, agentDir);
                if (!trusted) {
                    report(ctx, "Project hooks require saved Pi trust or --approve-project-hooks");
                }
            } catch {
                report(ctx, "Could not check saved Pi trust. Project hooks are disabled");
            }
        }
        config = loadConfig({
            globalFile: join(agentDir, "hooks.json"),
            projectFile,
            trusted,
            report: (diagnostic) => report(ctx, diagnostic),
        });
        pending = [];
        pendingPrompt = new WeakMap();
        queueCandidates.clear();
        startingUser = false;
        continued = false;
        preContext.clear();
        if (event.reason !== "reload") {
            await start(event.reason === "new" ? "clear" : event.reason, ctx);
        }
    });

    pi.on("session_shutdown", async (event, ctx) => {
        if (event.reason === "reload") {
            return;
        }
        const reason = (mode) =>
            mode === "codex" ? "other" : (endReasons.get(event.reason) ?? "other");
        await fire("SessionEnd", ctx, {
            fields: (mode) => ({ reason: reason(mode) }),
            subject: reason,
            deadline: performance.now() + 3_000,
        });
    });

    pi.on("input", async (event, ctx) => {
        queueCandidates.delete(event.text);
        if (event.source === "extension") {
            return;
        }
        const outcome = await fire("UserPromptSubmit", ctx, {
            fields: { prompt: event.text },
            signal: ctx.signal,
        });
        if (outcome.blocked || outcome.stop) {
            report(ctx, `Prompt blocked: ${outcome.blocked ?? outcome.stop}`);
            return { action: "handled" };
        }
        if (!outcome.contexts.length) {
            return;
        }
        if (event.streamingBehavior && !ctx.isIdle()) {
            pi.sendMessage(message(outcome.contexts.join("\n\n")), {
                deliverAs: event.streamingBehavior,
            });
            return;
        }
        // Pi carries this array through template expansion to before_agent_start.
        const images = [...(event.images ?? [])];
        const submission = { text: event.text, contexts: outcome.contexts };
        pendingPrompt.set(images, submission);
        // Bound abandoned inputs when another extension consumes prompts without starting a run.
        if (queueCandidates.size >= 64) {
            queueCandidates.delete(queueCandidates.keys().next().value);
        }
        queueCandidates.set(event.text, submission);
        return { action: "transform", text: event.text, images };
    });

    pi.on("before_agent_start", (event) => {
        continued = false;
        const contexts = pending.splice(0);
        startingUser = event.messageType === "user";
        const submission = pendingPrompt.get(event.images);
        if (startingUser && submission) {
            contexts.push(...submission.contexts);
            if (queueCandidates.get(submission.text) === submission) {
                queueCandidates.delete(submission.text);
            }
            pendingPrompt.delete(event.images);
        }
        if (contexts.length) {
            return { message: message(contexts.join("\n\n")) };
        }
    });

    // Pi may queue an initially idle input after our handler returns. Queuing drops
    // the image array identity and skips before_agent_start. Match only exact text
    // at delivery, after template expansion, and never the run's starting message.
    pi.on("message_start", ({ message: current }) => {
        if (current.role !== "user") {
            return;
        }
        if (startingUser) {
            startingUser = false;
            return;
        }
        const first = current.content[0];
        if (first?.type !== "text") {
            return;
        }
        const submission = queueCandidates.get(first.text);
        if (submission) {
            queueCandidates.delete(first.text);
            first.text = [first.text, "[pi-hooks]", ...submission.contexts].join("\n\n");
        }
    });

    pi.on("agent_settled", () => {
        queueCandidates.clear();
        startingUser = false;
    });

    pi.on("tool_call", async (event, ctx) => {
        const tool = toolData(event);
        const outcome = await fire("PreToolUse", ctx, { tool, signal: ctx.signal });
        if (outcome.stop) {
            return { block: true, reason: outcome.stop, terminate: true };
        }
        if (outcome.blocked) {
            return { block: true, reason: outcome.blocked };
        }
        if (ctx.signal?.aborted) {
            return;
        }
        if (tool.input !== event.input) {
            for (const key of Object.keys(event.input)) {
                delete event.input[key];
            }
            Object.assign(event.input, tool.input);
        }
        if (outcome.contexts.length) {
            preContext.set(event.toolCallId, outcome.contexts);
        }
    });

    pi.on("tool_result", async (event, ctx) => {
        const plaintext = () =>
            event.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n");
        const fields = (mode) =>
            event.isError && mode === "claude"
                ? { error: plaintext(), is_interrupt: ctx.signal?.aborted ?? false }
                : {
                      tool_response:
                          mode === "codex"
                              ? plaintext()
                              : {
                                    content: event.content,
                                    details: event.details,
                                    structuredContent: event.structuredContent,
                                },
                  };
        const prefix = preContext.get(event.toolCallId) ?? [];
        preContext.delete(event.toolCallId);
        const tool = toolData(event);
        const outcome = await fire("PostToolUse", ctx, {
            tool,
            fields,
            signal: ctx.signal,
            toolError: event.isError,
        });
        const feedback = [
            ...prefix,
            ...outcome.contexts,
            ...[outcome.blocked, outcome.stop].filter(Boolean),
        ];
        if (!feedback.length) {
            return;
        }
        const content = [
            ...(outcome.replaceResult ? [] : event.content),
            { type: "text", text: feedback.join("\n\n") },
        ];
        return {
            content,
            ...(outcome.replaceResult ? {} : { structuredContent: event.structuredContent }),
        };
    });

    pi.on("tool_execution_end", (event) => {
        preContext.delete(event.toolCallId);
    });

    pi.on("agent_before_settle", async (event, ctx) => {
        if (event.outcome !== "completed") {
            return;
        }
        const last = event.context.contextMessages.findLast((entry) => entry.role === "assistant");
        const lastText = Array.isArray(last?.content)
            ? last.content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join("\n")
            : null;
        const outcome = await fire("Stop", ctx, {
            fields: {
                stop_hook_active: continued,
                last_assistant_message: lastText,
            },
            signal: ctx.signal,
        });
        if (outcome.stop || ctx.signal?.aborted) {
            return;
        }
        const shouldContinue = Boolean(
            !continued && (outcome.blocked || outcome.continueForContext),
        );
        if (shouldContinue) {
            continued = true;
        }
        const feedback = [
            ...outcome.contexts,
            ...(shouldContinue && outcome.blocked ? [outcome.blocked] : []),
        ];
        if (!feedback.length) {
            return;
        }
        return {
            entries: [
                ...event.entries,
                { type: "custom_message", ...message(feedback.join("\n\n")) },
            ],
            ...(shouldContinue ? { continue: true } : {}),
        };
    });

    pi.on("session_before_compact", async (event, ctx) => {
        const trigger = compactTrigger(event);
        const outcome = await fire("PreCompact", ctx, {
            fields: (mode) => ({
                trigger,
                ...(mode === "claude"
                    ? { custom_instructions: event.customInstructions ?? null }
                    : {}),
            }),
            subject: () => trigger,
            signal: event.signal,
        });
        if (!outcome.blocked && !outcome.stop) {
            return;
        }
        report(ctx, `Compaction blocked: ${outcome.blocked ?? outcome.stop}`);
        return { cancel: true };
    });

    pi.on("session_compact", async (event, ctx) => {
        const trigger = compactTrigger(event);
        await fire("PostCompact", ctx, {
            fields: { trigger, compact_summary: event.compactionEntry.summary },
            subject: () => trigger,
            signal: ctx.signal,
        });
        await start("compact", ctx);
    });
}
