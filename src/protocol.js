import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isObject, toolCondition } from "./config.js";

// Tool aliases, Claude file fields and exit-code conventions adapted from @cheetahbyte/pi-hooks.
const aliases = new Map([
    ["bash", "Bash"],
    ["read", "Read"],
    ["write", "Write"],
    ["edit", "Edit"],
    ["grep", "Grep"],
    ["find", "Glob"],
    ["ls", "LS"],
]);
const fileTools = new Set(["read", "write", "edit"]);

function spellings(path) {
    const decomposed = path.normalize("NFD");
    return [
        path,
        path.replace(/ (AM|PM)\./gi, "\u202f$1."),
        decomposed,
        path.replace(/'/g, "’"),
        decomposed.replace(/'/g, "’"),
    ];
}

// Pi 1.11 varies only the supplied spelling, never the working or home directory.
function filePath(name, path, cwd) {
    if (path.startsWith("file://")) {
        try {
            path = fileURLToPath(path);
        } catch {
            // Run conditional hooks conservatively when Pi cannot decode a URL.
            return;
        }
    }
    const place = (value) =>
        value === "~" || value.startsWith("~/")
            ? join(homedir(), value.slice(2))
            : resolve(cwd, value);
    const original = place(path);
    if (name === "write") {
        return original;
    }
    const plain = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
    const candidates = new Set(spellings(path));
    if (plain !== path) {
        for (const variant of spellings(plain)) {
            candidates.add(variant);
        }
    }
    if (candidates.size === 1) {
        return original;
    }
    for (const variant of candidates) {
        const candidate = variant === path ? original : place(variant);
        try {
            // A dangling symlink is an existing entry. Only absence permits fallback.
            lstatSync(candidate);
            return candidate;
        } catch (error) {
            if (error.code !== "ENOENT") {
                return candidate;
            }
        }
    }
    return original;
}

export function toolSubjects(name) {
    const alias = aliases.get(name);
    return alias ? [name, alias] : [name];
}

export function toolPayload(mode, name, args, cwd, subjects = toolSubjects(name)) {
    const alias = subjects[1] ?? name;
    const tool = mode === "claude" || name === "bash" ? alias : name;
    const input = { ...args };
    if (mode === "claude" && fileTools.has(name) && typeof args.path === "string") {
        input.file_path = filePath(name, args.path, cwd);
        if (name === "edit" && isObject(args.edits?.[0])) {
            input.old_string = args.edits[0].oldText;
            input.new_string = args.edits[0].newText;
        }
    }
    return { tool, input, subjects };
}

export function matchesIf(rule, subjects, input, cwd) {
    if (!rule) {
        return true;
    }
    const [, tool, pattern] = toolCondition.exec(rule);
    if (!subjects.includes(tool)) {
        return false;
    }
    if (pattern === undefined) {
        return true;
    }
    if (typeof input.command === "string") {
        // Shell syntax beyond simple commands and separators is ambiguous. Run the hook.
        if (/[^\w \t\n./:=+,@%&;|-]/.test(input.command)) {
            return true;
        }
        return input.command.split(/[&|;\n]+/).some((part) =>
            matchGlob(
                pattern.replace(/[ \t]+/g, " "),
                part
                    .trim()
                    .replace(/[ \t]+/g, " ")
                    .replace(/^(?:[A-Za-z_]\w*=\S* )+/, ""),
            ),
        );
    }
    if (typeof input.file_path === "string") {
        // Test both absolute and project-relative paths with the host's glob semantics.
        return globPath(input.file_path, cwd, pattern);
    }
    return true;
}

function globPath(path, cwd, pattern) {
    const relative = path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
    const subject = !pattern.includes("/")
        ? path.split("/").at(-1)
        : pattern.startsWith("/")
          ? path
          : relative;
    return matchGlob(pattern, subject, true);
}

function matchGlob(pattern, subject, pathMode = false) {
    if (!pattern.includes("*")) {
        return pattern === subject;
    }
    // A single leading or trailing star needs no dynamic programming.
    const star = pattern.indexOf("*");
    if (star === pattern.lastIndexOf("*")) {
        const prefix = pattern.slice(0, star);
        const suffix = pattern.slice(star + 1);
        if (
            subject.length < prefix.length + suffix.length ||
            !subject.startsWith(prefix) ||
            !subject.endsWith(suffix)
        ) {
            return false;
        }
        return (
            !pathMode || !subject.slice(prefix.length, subject.length - suffix.length).includes("/")
        );
    }
    const tokens = pathMode ? /\*\*\/|\*\*|\*|[^*]/g : /\*+|[^*]/g;
    // Each row tracks which subject prefixes the parsed tokens can match.
    let previous = new Uint8Array(subject.length + 1);
    let current = new Uint8Array(previous.length);
    previous[0] = 1;
    for (const [token] of pattern.matchAll(tokens)) {
        const wildcard = token.startsWith("*");
        const directories = pathMode && token === "**/";
        const segment = pathMode && token === "*";
        let seenPrefix = previous[0];
        current[0] = wildcard ? previous[0] : 0;
        for (let end = 1; end <= subject.length; end++) {
            const character = subject[end - 1];
            if (directories) {
                current[end] = Number(previous[end] || (character === "/" && seenPrefix));
            } else if (wildcard) {
                current[end] = Number(
                    previous[end] || (current[end - 1] && (!segment || character !== "/")),
                );
            } else {
                current[end] = Number(previous[end - 1] && character === token);
            }
            seenPrefix ||= previous[end];
        }
        [previous, current] = [current, previous];
    }
    return Boolean(previous[subject.length]);
}

const text = (value) => typeof value === "string" && value.length > 0 && !value.includes("\0");
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const hasOnly = (value, keys) => Object.keys(value).every((key) => keys.includes(key));

export function replacement(name, mode, updated) {
    const input = { ...updated };
    if (mode === "claude" && fileTools.has(name) && Object.hasOwn(input, "file_path")) {
        // Claude's spelling takes precedence when a script echoes Pi's original path too.
        input.path = input.file_path;
        delete input.file_path;
    }
    if (
        name === "edit" &&
        mode === "claude" &&
        (Object.hasOwn(input, "old_string") || Object.hasOwn(input, "new_string"))
    ) {
        if (!text(input.old_string) || typeof input.new_string !== "string") {
            return;
        }
        const edit = { oldText: input.old_string, newText: input.new_string };
        input.edits = Array.isArray(input.edits) ? [edit, ...input.edits.slice(1)] : [edit];
        delete input.old_string;
        delete input.new_string;
    }
    switch (name) {
        case "bash":
            if (
                text(input.command) &&
                hasOnly(input, ["command", "timeout"]) &&
                (input.timeout === undefined ||
                    (Number.isFinite(input.timeout) &&
                        input.timeout > 0 &&
                        input.timeout * 1000 <= 2147483647))
            ) {
                return input;
            }
            break;
        case "read":
            if (
                text(input.path) &&
                hasOnly(input, ["path", "offset", "limit"]) &&
                (input.offset === undefined || positive(input.offset)) &&
                (input.limit === undefined || positive(input.limit))
            ) {
                return input;
            }
            break;
        case "write":
            if (
                text(input.path) &&
                typeof input.content === "string" &&
                hasOnly(input, ["path", "content"])
            ) {
                return input;
            }
            break;
        case "edit":
            if (
                text(input.path) &&
                hasOnly(input, ["path", "edits"]) &&
                Array.isArray(input.edits) &&
                input.edits.length &&
                input.edits.every(
                    (edit) =>
                        isObject(edit) &&
                        hasOnly(edit, ["oldText", "newText"]) &&
                        text(edit.oldText) &&
                        typeof edit.newText === "string",
                )
            ) {
                return input;
            }
    }
}

const decisionEvents = new Set([
    "PreToolUse",
    "UserPromptSubmit",
    "PostToolUse",
    "PostToolUseFailure",
    "PreCompact",
    "Stop",
]);
const contextEvents = new Set([
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
]);
const plainText = new Set(["SessionStart", "UserPromptSubmit"]);
const informational = new Set(["SessionEnd", "PostCompact"]);
const common = [
    "continue",
    "stopReason",
    "systemMessage",
    "suppressOutput",
    "decision",
    "reason",
    "hookSpecificOutput",
];
const specificFields = [
    "hookEventName",
    "additionalContext",
    "permissionDecision",
    "permissionDecisionReason",
    "updatedInput",
];
const bad = (error) => ({ error: `invalid response: ${error}` });

export function interpret(event, mode, result, onFailure) {
    if (result.kind !== "exit") {
        return { error: result.kind };
    }
    const { code, stdout, stderr } = result;
    if (code === 2 && decisionEvents.has(event)) {
        const structured =
            mode === "claude" && stdout.startsWith("{")
                ? interpret(event, mode, { ...result, code: 0 })
                : {};
        return {
            block: structured.block || stderr || "Hook rejected the action (exit 2)",
            ...(structured.stop ? { stop: structured.stop } : {}),
        };
    }
    if (code !== 0) {
        if (
            mode === "claude" &&
            code !== 2 &&
            onFailure !== "block" &&
            stdout.startsWith("{") &&
            stdout.endsWith("}")
        ) {
            const structured = interpret(event, mode, { ...result, code: 0 });
            if (!structured.error) {
                return structured;
            }
        }
        return { error: `command failed (exit ${code})` };
    }
    if (!stdout) {
        return {};
    }
    const objectOutput =
        stdout.startsWith("{") &&
        (mode === "codex" || onFailure === "block" || stdout.endsWith("}"));
    if (!objectOutput && !(mode === "codex" && stdout.startsWith("["))) {
        if (plainText.has(event)) {
            return { context: stdout };
        }
        if (event === "PreCompact" && mode === "claude") {
            return bad("Pi cannot apply hook-provided compaction instructions");
        }
        return event === "Stop" ? bad("Stop requires a JSON object") : {};
    }

    let output;
    try {
        output = JSON.parse(stdout);
    } catch {
        return bad("expected valid JSON");
    }
    if (!isObject(output) || !hasOnly(output, common)) {
        return bad("expected an object with supported output fields");
    }
    if (
        ["reason", "stopReason", "systemMessage"].some(
            (field) => output[field] !== undefined && typeof output[field] !== "string",
        ) ||
        ["continue", "suppressOutput"].some(
            (field) => output[field] !== undefined && typeof output[field] !== "boolean",
        )
    ) {
        return bad("incorrect type for a common output field");
    }
    const specific = output.hookSpecificOutput ?? {};
    if (
        (output.hookSpecificOutput !== undefined && !isObject(output.hookSpecificOutput)) ||
        !hasOnly(specific, specificFields) ||
        (specific.hookEventName !== undefined && specific.hookEventName !== event) ||
        ["additionalContext", "permissionDecisionReason"].some(
            (field) => specific[field] !== undefined && typeof specific[field] !== "string",
        )
    ) {
        return bad("incorrect hookSpecificOutput fields or event");
    }
    const permission = specific.permissionDecision;
    if (event === "PreToolUse" && mode === "claude" && permission === "defer") {
        return bad("Pi cannot defer and resume a pending tool call");
    }
    const legacy = output.decision;
    const allowedPermissions = mode === "claude" ? ["allow", "deny", "ask"] : ["allow", "deny"];
    if (
        (permission !== undefined &&
            (event !== "PreToolUse" || !allowedPermissions.includes(permission))) ||
        (legacy !== undefined &&
            (!decisionEvents.has(event) ||
                !(
                    event === "PreToolUse" && mode === "claude" ? ["approve", "block"] : ["block"]
                ).includes(legacy)))
    ) {
        return bad("decision unsupported for this event or compatibility mode");
    }
    if (
        legacy &&
        permission &&
        !(
            (legacy === "block" && permission === "deny") ||
            (legacy === "approve" && permission === "allow")
        )
    ) {
        return bad("conflicting decisions");
    }
    if (
        specific.updatedInput !== undefined &&
        (!isObject(specific.updatedInput) ||
            event !== "PreToolUse" ||
            (mode === "codex" && permission !== "allow"))
    ) {
        return bad("unsupported updatedInput");
    }
    if (specific.additionalContext !== undefined && !contextEvents.has(event)) {
        return bad("additionalContext unsupported for this event");
    }
    if (
        mode === "codex" &&
        event === "PreToolUse" &&
        [output.continue, output.stopReason, output.suppressOutput].some(
            (value) => value !== undefined,
        )
    ) {
        return bad("continue, stopReason and suppressOutput are unsupported for Codex PreToolUse");
    }
    if (mode === "claude" && event === "PreCompact" && output.continue === false) {
        return bad("Claude PreCompact uses decision: block or exit 2");
    }
    if (output.continue === false && !decisionEvents.has(event) && !informational.has(event)) {
        return bad("Pi cannot stop at this event");
    }
    const reason = specific.permissionDecisionReason || output.reason;
    const block =
        permission === "deny" || legacy === "block"
            ? reason || "Hook rejected the action"
            : undefined;
    return {
        block,
        stop:
            output.continue === false && !informational.has(event)
                ? output.stopReason || "Hook requested a stop"
                : undefined,
        ask: permission === "ask" ? reason || "A hook requests confirmation" : undefined,
        context: specific.additionalContext,
        updatedInput: specific.updatedInput,
        notice: output.systemMessage,
    };
}
