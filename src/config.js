import { readFileSync } from "node:fs";

const events = new Set([
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
    "PreCompact",
    "PostCompact",
]);

const toolEvents = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
const blockingEvents = new Set(["UserPromptSubmit", "PreToolUse", "PreCompact"]);
const unfilteredEvents = new Set(["UserPromptSubmit", "Stop"]);
export const isObject = (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value);
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const nonempty = (value) =>
    typeof value === "string" && value.trim() !== "" && !value.includes("\0");
const stringList = (value) =>
    Array.isArray(value) && value.every((item) => typeof item === "string" && !item.includes("\0"));
const allowed = (obj, fields) => Object.keys(obj).find((key) => !fields.includes(key));
const modeNames = new Set(["claude", "codex"]);
export const toolCondition = /^([\w-]+)(?:\(([^()\r\n\u2028\u2029]+)\))?$/;

const defaultTimeout = (event) =>
    event === "SessionEnd" ? 1.5 : event === "UserPromptSubmit" ? 30 : 60;

function invalidHandler(event, mode, hook) {
    if (!isObject(hook)) {
        return "expected a command handler object";
    }
    if (hook.type !== "command") {
        return "only type: command is supported";
    }
    const unknown = allowed(hook, [
        "id",
        "description",
        "enabled",
        "type",
        "command",
        "args",
        "timeout",
        "onFailure",
        "statusMessage",
        "shell",
        "if",
        "once",
        "async",
        "asyncRewake",
        "commandWindows",
        "additionalContextLimit",
    ]);
    if (unknown !== undefined) {
        return `unsupported handler field: ${unknown || '""'}`;
    }
    if (
        hook.id !== undefined &&
        (typeof hook.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(hook.id))
    ) {
        return "id must contain 1 to 64 letters, digits, underscores or hyphens";
    }
    if (hook.description !== undefined && typeof hook.description !== "string") {
        return "description must be a string";
    }
    if (hook.enabled !== undefined && typeof hook.enabled !== "boolean") {
        return "enabled must be boolean";
    }
    if (!nonempty(hook.command)) {
        return "command must be a nonempty string without NUL bytes";
    }
    if (hook.args !== undefined && !stringList(hook.args)) {
        return "args must be an array of strings without NUL bytes";
    }
    if (
        hook.timeout !== undefined &&
        !(Number.isFinite(hook.timeout) && hook.timeout >= 0.001 && hook.timeout <= 600)
    ) {
        return "timeout must be a number between 0.001 and 600 seconds";
    }
    if (hook.onFailure !== undefined && !["continue", "block"].includes(hook.onFailure)) {
        return "invalid onFailure value";
    }
    if (hook.onFailure === "block" && !blockingEvents.has(event)) {
        return "Pi cannot block this event on hook failure";
    }
    if (hook.statusMessage !== undefined && typeof hook.statusMessage !== "string") {
        return "statusMessage must be a string";
    }
    for (const key of ["async", "asyncRewake", "once"]) {
        if (hook[key] !== undefined && hook[key] !== false) {
            return `${key} is unsupported for Pi hooks (omit it or use false)`;
        }
    }
    if (hook.commandWindows !== undefined && typeof hook.commandWindows !== "string") {
        return "commandWindows must be a string";
    }
    if (
        hook.additionalContextLimit !== undefined &&
        !(Number.isInteger(hook.additionalContextLimit) && hook.additionalContextLimit > 0)
    ) {
        return "additionalContextLimit must be a positive integer";
    }
    if (hook.shell !== undefined && hook.shell !== "bash") {
        return "shell must be bash on supported platforms";
    }
    if (
        hook.if !== undefined &&
        !(
            mode === "claude" &&
            toolEvents.has(event) &&
            typeof hook.if === "string" &&
            toolCondition.test(hook.if)
        )
    ) {
        return "if requires a Claude tool matcher such as Bash(git *)";
    }
}

export function parseConfig(data, file, scope, report) {
    const records = new Map();
    const error = (where, reason) => report(`${file}${where ? ` ${where}` : ""}: ${reason}`);
    const result = { records, projectEnv: [] };
    if (!isObject(data)) {
        error("", "expected a JSON object");
        return result;
    }
    const unknown = allowed(data, [
        "$schema",
        "version",
        "description",
        "disableAllHooks",
        "projectEnv",
        "hooks",
    ]);
    if (unknown !== undefined) {
        error("", `unsupported configuration field: ${unknown || '""'}`);
    }
    if (data.version !== undefined && data.version !== 1) {
        error("", "unsupported configuration version (expected 1)");
        return result;
    }
    if (data.$schema !== undefined && typeof data.$schema !== "string") {
        error("", "$schema must be a string");
    }
    if (data.description !== undefined && typeof data.description !== "string") {
        error("", "description must be a string");
    }
    if (data.projectEnv !== undefined) {
        if (scope === "project") {
            error("", "projectEnv must be set in the global file");
        } else if (
            stringList(data.projectEnv) &&
            data.projectEnv.every((name) => envName.test(name))
        ) {
            result.projectEnv = data.projectEnv;
        } else {
            error("", "projectEnv must contain environment variable names");
        }
    }
    if (data.disableAllHooks !== undefined && typeof data.disableAllHooks !== "boolean") {
        error("", "disableAllHooks must be boolean");
    }
    if (data.disableAllHooks === true) {
        return result;
    }
    if (!isObject(data.hooks)) {
        error("", "hooks must be an object");
        return result;
    }
    for (const [event, groups] of Object.entries(data.hooks)) {
        if (!events.has(event)) {
            error(event, "unsupported hook event: no equivalent in this extension's Pi contract");
            continue;
        }
        if (!Array.isArray(groups)) {
            error(event, "expected an array of hook groups");
            continue;
        }
        const entries = [];
        records.set(event, entries);
        for (const [groupIndex, group] of groups.entries()) {
            const where = `${event}[${groupIndex}]`;
            if (!isObject(group) || !Array.isArray(group.hooks) || group.hooks.length === 0) {
                error(where, "expected a group with a nonempty hooks array");
                continue;
            }
            const field = allowed(group, ["matcher", "compatibility", "hooks"]);
            const mode = group.compatibility === undefined ? "claude" : group.compatibility;
            let groupError =
                field !== undefined ? `unsupported group field: ${field || '""'}` : undefined;
            if (!modeNames.has(mode)) {
                groupError ??= "invalid compatibility";
            }
            if (group.matcher !== undefined && typeof group.matcher !== "string") {
                groupError ??= "matcher must be a string";
            }
            if (mode === "codex" && event === "PostToolUseFailure") {
                groupError ??= "Codex delivers tool errors to PostToolUse";
            }
            let matcher;
            if (
                !groupError &&
                group.matcher &&
                group.matcher !== "*" &&
                !unfilteredEvents.has(event)
            ) {
                try {
                    matcher = new RegExp(group.matcher);
                } catch {
                    groupError = "invalid matcher regular expression";
                }
            }
            if (groupError) {
                error(where, groupError);
            }
            for (const [index, hook] of group.hooks.entries()) {
                const key = `${where}.hooks[${index}]`;
                const invalid = groupError ?? invalidHandler(event, mode, hook);
                if (invalid) {
                    if (!groupError) {
                        error(key, invalid);
                    }
                    // A malformed protective handler must not silently open its configured gate.
                    if (hook?.onFailure !== "block" || !blockingEvents.has(event)) {
                        continue;
                    }
                }
                const timeout = hook.timeout ?? defaultTimeout(event);
                const identity = invalid
                    ? key
                    : JSON.stringify([
                          scope,
                          mode,
                          hook.command,
                          hook.args,
                          hook.shell ?? null,
                          timeout,
                          hook.onFailure ?? "continue",
                          hook.if,
                          hook.additionalContextLimit,
                      ]);
                entries.push({
                    id: !invalid && hook.id ? hook.id : key,
                    position: key,
                    enabled: invalid || hook.enabled !== false,
                    identity,
                    timeout,
                    conditionTool: !invalid && hook.if ? toolCondition.exec(hook.if)[1] : undefined,
                    event,
                    hook,
                    matcher,
                    mode,
                    scope,
                    location: `${file} ${key}`,
                    invalid: Boolean(invalid),
                });
            }
        }
    }
    return result;
}

function eventRecords(config, event, toolError) {
    const matched = config?.records.get(event) ?? [];
    if (!toolError) {
        return matched;
    }
    return [
        ...(config?.records.get("PostToolUseFailure") ?? []),
        ...matched.filter(({ mode }) => mode === "codex"),
    ];
}

export function loadConfig({ globalFile, projectFile, trusted, report, inspectDisabled = false }) {
    function load(file, scope) {
        let source;
        try {
            source = readFileSync(file, "utf8");
        } catch (error) {
            if (error.code !== "ENOENT") {
                report(`${file}: could not read hooks configuration (${error.code ?? "error"})`);
            }
            return { records: new Map(), projectEnv: [] };
        }
        let data;
        try {
            data = JSON.parse(source);
        } catch {
            report(`${file}: invalid JSON`);
            return { records: new Map(), projectEnv: [] };
        }
        if (inspectDisabled && data?.disableAllHooks === true && data.hooks !== undefined) {
            data.disableAllHooks = false;
        }
        return { ...parseConfig(data, file, scope, report), loaded: true };
    }
    const global = load(globalFile, "global");
    const project = trusted ? load(projectFile, "project") : undefined;
    const records = new Map();
    for (const event of events) {
        records.set(event, [
            ...eventRecords(global, event, false),
            ...eventRecords(project, event, false),
        ]);
    }
    const errors = [
        ...eventRecords(global, "PostToolUse", true),
        ...eventRecords(project, "PostToolUse", true),
    ];
    return {
        projectLoaded: project?.loaded === true,
        projectEnv: global.projectEnv,
        entries: [...records.values()].flat(),
        forEvent: (event, toolError = false) =>
            toolError && event === "PostToolUse" ? errors : (records.get(event) ?? []),
    };
}
