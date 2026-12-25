import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { loadConfig } from "./config.js";
import { createControls, projectChanges } from "./controls.js";
import { dispatch } from "./dispatch.js";

const promptKey = (text) => createHash("sha256").update(text, "utf16le").digest("hex");
const withContext = (text, contexts) => [text, "[pi-hooks]", ...contexts].join("\n\n");

const customType = "pi-hooks";
const message = (content) => ({ customType, content, display: false });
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

    let unsubscribeStop;
    let stopController;
    function syncStop() {
        unsubscribeStop?.();
        unsubscribeStop = config.forEvent("Stop").some((entry) => entry.enabled)
            ? pi.on("agent_before_settle", beforeSettle)
            : undefined;
    }
    const controls = createControls(pi, inspect, syncStop);
    function fire(eventName, ctx, options) {
        return dispatch(pi, config, eventName, ctx, options, report, controls);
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

    function inspect(ctx, diagnostic, inspectDisabled = false) {
        const agentDir = getAgentDir();
        const projectFile = join(ctx.cwd, projectDir, "hooks.json");
        let trusted = false;
        const piTrusted = ctx.isProjectTrusted();
        const missing = piTrusted && !existsSync(projectFile);
        if (piTrusted && !missing) {
            try {
                trusted = approveProjectHooks(ctx.cwd, agentDir);
                if (!trusted) {
                    diagnostic("Project hooks require saved Pi trust or --approve-project-hooks");
                }
            } catch {
                diagnostic("Could not check saved Pi trust. Project hooks are disabled");
            }
        }
        const result = loadConfig({
            globalFile: join(agentDir, "hooks.json"),
            projectFile,
            trusted,
            inspectDisabled,
            report: diagnostic,
        });
        let projectStatus = "untrusted";
        if (missing) {
            projectStatus = "missing";
        } else if (trusted) {
            projectStatus = result.projectLoaded ? "loaded" : "unavailable";
        } else if (piTrusted) {
            projectStatus = "not approved";
        }
        return { ...result, missing, projectStatus };
    }

    pi.on("session_start", async (event, ctx) => {
        config = inspect(ctx, (msg) => report(ctx, msg));
        let changes = [];
        if (config.projectLoaded || config.missing) {
            try {
                changes = projectChanges(getAgentDir(), ctx.cwd, config.entries, config.missing);
                if (changes.length) {
                    report(
                        ctx,
                        "Project hooks changed since last load: " +
                            changes.join(", ").slice(0, 1000) +
                            " · /hooks changes",
                    );
                }
            } catch {
                report(ctx, "Could not compare project hook settings");
            }
        }
        controls.reset(config, changes);
        stopController?.abort();
        syncStop();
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
        stopController?.abort();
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
        if (!config?.forEvent("UserPromptSubmit").length) {
            return;
        }
        if (queueCandidates.size) {
            queueCandidates.delete(promptKey(event.text));
        }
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
        // A separate custom message consumes a whole turn in Pi's one-at-a-time queues.
        if (event.streamingBehavior && !ctx.isIdle()) {
            return {
                action: "transform",
                text: withContext(event.text, outcome.contexts),
                images: event.images,
            };
        }
        // Pi carries this array through template expansion to before_agent_start.
        const images = [...(event.images ?? [])];
        const submission = { key: promptKey(event.text), contexts: outcome.contexts };
        pendingPrompt.set(images, submission);
        // Bound abandoned inputs when another extension consumes prompts without starting a run.
        if (queueCandidates.size >= 64) {
            queueCandidates.delete(queueCandidates.keys().next().value);
        }
        queueCandidates.set(submission.key, submission);
        return { action: "transform", text: event.text, images };
    });

    pi.on("before_agent_start", (event) => {
        continued = false;
        const contexts = pending.splice(0);
        startingUser = event.messageType === "user";
        const submission = pendingPrompt.get(event.images);
        if (startingUser && submission) {
            contexts.push(...submission.contexts);
            if (queueCandidates.get(submission.key) === submission) {
                queueCandidates.delete(submission.key);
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
        if (!queueCandidates.size) {
            return;
        }
        const submission = queueCandidates.get(promptKey(first.text));
        if (submission) {
            queueCandidates.delete(submission.key);
            first.text = withContext(first.text, submission.contexts);
        }
    });

    pi.on("agent_settled", () => {
        queueCandidates.clear();
        preContext.clear();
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

    async function beforeSettle(event, ctx) {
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
        // Pi 1.11 finishes its agent before this boundary, so ctx.signal is usually absent.
        const controller = new AbortController();
        stopController = controller;
        const signal = ctx.signal
            ? AbortSignal.any([ctx.signal, controller.signal])
            : controller.signal;
        const unsubscribe =
            ctx.mode === "tui"
                ? ctx.ui.onTerminalInput((data) => {
                      if (data === "\x1b" || data === "\x03") {
                          controller.abort();
                      }
                      return undefined;
                  })
                : undefined;
        let outcome;
        try {
            outcome = await fire("Stop", ctx, {
                fields: { stop_hook_active: continued, last_assistant_message: lastText },
                signal,
                deadline: ctx.signal || unsubscribe ? undefined : performance.now() + 3000,
            });
        } finally {
            unsubscribe?.();
            if (stopController === controller) {
                stopController = undefined;
            }
        }
        if (outcome.stop || signal.aborted) {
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
    }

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
