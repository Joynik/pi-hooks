import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { loadConfig, parseConfig } from "../src/config.js";
import { registerHooks } from "../src/extension.js";
import { hookEnvironment, runCommand } from "../src/process.js";
import { interpret, matchesIf, replacement, toolPayload } from "../src/protocol.js";

const exit = (code, stdout = "", stderr = "") => ({ kind: "exit", code, stdout, stderr });
const handler = (command, extra = {}) => ({ type: "command", command, ...extra });
const group = (hooks, extra = {}) => ({ hooks, ...extra });
const config = (hooks, extra = {}) => ({ version: 1, hooks, ...extra });

function folder(t) {
    const cwd = mkdtempSync(join(tmpdir(), "pi-hooks-test-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    return cwd;
}

function fixture(t, global, project, initialTrust = true, approved = true) {
    const cwd = folder(t);
    const agent = join(cwd, "agent");
    mkdirSync(agent);
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(agent, "hooks.json"), JSON.stringify(global));
    if (project) {
        writeFileSync(join(cwd, ".pi/hooks.json"), JSON.stringify(project));
    }
    const handlers = new Map();
    const notices = [];
    const messages = [];
    let trusted = initialTrust;
    const ctx = {
        cwd,
        hasUI: true,
        isProjectTrusted: () => trusted,
        isIdle: () => true,
        ui: { notify: (text) => notices.push(text), confirm: async () => false },
        sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined },
        model: { id: "mock-model" },
    };
    registerHooks(
        {
            on: (name, callback) => handlers.set(name, callback),
            getAllTools: () => [
                { name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
            ],
            sendMessage: (message) => messages.push(message),
        },
        { getAgentDir: () => agent, projectDir: ".pi", approveProjectHooks: () => approved },
    );
    return {
        cwd,
        ctx,
        notices,
        messages,
        setTrust: (value) => {
            trusted = value;
        },
        emit: (name, event) => handlers.get(name)(event, ctx),
    };
}

test("invalid configuration and unsupported records identify their location", () => {
    const messages = [];
    const { records } = parseConfig(
        config(
            {
                PermissionRequest: [],
                PreToolUse: [
                    group([handler("/bin/true", { timeout: "2" })]),
                    group([handler("/bin/true", { onFailure: "block" })], { matcher: "[" }),
                    group([{ type: "http", url: "https://example.invalid" }]),
                    group([handler("/bin/true", { async: true })]),
                    group([handler("/bin/true")], { matcher: "^read$" }),
                ],
            },
            { projectEnv: ["TEST_TOKEN"] },
        ),
        "/project/.pi/hooks.json",
        "project",
        (message) => messages.push(message),
    );
    assert.equal(records.get("PreToolUse").length, 2);
    assert.equal(records.get("PreToolUse")[0].invalid, true);
    assert.equal(messages.length, 6);
    assert.match(messages.join("\n"), /PermissionRequest: unsupported hook event/);
    assert.match(messages.join("\n"), /PreToolUse\[0\]\.hooks\[0\]: timeout/);
    assert.match(messages.join("\n"), /PreToolUse\[1\]: invalid matcher/);
    assert.match(messages.join("\n"), /only type: command/);
    assert.match(messages.join("\n"), /async is unsupported/);
});

test("the parser rejects null compatibility, NUL arguments, and multiline tool conditions", () => {
    const diagnostics = [];
    const { records } = parseConfig(
        config({
            PreToolUse: [
                group([handler("true")], { compatibility: null }),
                group([handler("true", { args: ["bad\0arg"] })]),
                group([handler("true", { if: "Bash(line\rbreak)" })]),
            ],
        }),
        "/agent/hooks.json",
        "global",
        (diagnostic) => diagnostics.push(diagnostic),
    );
    assert.deepEqual(records.get("PreToolUse"), []);
    assert.equal(diagnostics.length, 3);
    assert.match(diagnostics[0], /invalid compatibility/);
    assert.match(diagnostics[1], /NUL bytes/);
    assert.match(diagnostics[2], /Claude tool matcher/);
});

test("invalid JSON is reported without opening an untrusted project file", (t) => {
    const cwd = folder(t);
    const globalFile = join(cwd, "global");
    const projectFile = join(cwd, "project");
    writeFileSync(globalFile, "{invalid");
    writeFileSync(projectFile, "{invalid");
    const errors = [];
    const loaded = loadConfig({
        globalFile,
        projectFile,
        trusted: false,
        report: (error) => errors.push(error),
    });
    assert.deepEqual(loaded.forEvent("SessionStart"), []);
    assert.deepEqual(errors, [`${globalFile}: invalid JSON`]);
});

test("startup runs global then trusted project hooks and deduplicates within each scope", async (t) => {
    const log = "printf x >> order";
    const global = config({
        SessionStart: [group([handler(log), handler(log), handler("printf g >> order")])],
    });
    const project = config({ SessionStart: [group([handler(log), handler("printf p >> order")])] });
    const f = fixture(t, global, project, false);
    await f.emit("session_start", { reason: "startup" });
    assert.equal(readFileSync(join(f.cwd, "order"), "utf8"), "xg");
    f.setTrust(true);
    await f.emit("session_start", { reason: "startup" });
    assert.equal(readFileSync(join(f.cwd, "order"), "utf8"), "xgxgxp");
    f.setTrust(false);
    await f.emit("session_compact", { reason: "manual", compactionEntry: { summary: "done" } });
    assert.equal(readFileSync(join(f.cwd, "order"), "utf8"), "xgxgxpxg");
});

test("disabling the project file leaves global hooks enabled", async (t) => {
    const global = config({ SessionStart: [group([handler("touch global")])] });
    const f = fixture(t, global, { disableAllHooks: true });
    await f.emit("session_start", { reason: "startup" });
    assert.ok(existsSync(join(f.cwd, "global")));
});

test("Pi trust without explicit hook approval runs only global hooks", async (t) => {
    const global = config({ SessionStart: [group([handler("touch global")])] });
    const project = config({ SessionStart: [group([handler("touch project")])] });
    const f = fixture(t, global, project, true, false);
    await f.emit("session_start", { reason: "startup" });
    assert.ok(existsSync(join(f.cwd, "global")));
    assert.equal(existsSync(join(f.cwd, "project")), false);
    assert.match(f.notices[0], /require saved Pi trust/);
});

test("Claude file payloads use Pi's POSIX path normalization and read fallbacks", (t) => {
    const cwd = folder(t);
    const file = join(cwd, "example\u2019s file.txt");
    writeFileSync(file, "example");
    const read = toolPayload("claude", "read", { path: "example's\u00a0file.txt" }, cwd);
    assert.equal(read.input.file_path, file);
    const write = toolPayload("claude", "write", { path: "@new\u00a0file.txt" }, cwd);
    assert.equal(write.input.file_path, join(cwd, "@new\u00a0file.txt"));
});

test("read and edit prefer literal paths and try alternate spellings only for missing entries", (t) => {
    const cwd = folder(t);
    const literal = "@file\u3000name";
    writeFileSync(join(cwd, literal), "literal");
    writeFileSync(join(cwd, "file name"), "other");
    writeFileSync(join(cwd, "editor’s note"), "fallback");
    for (const name of ["read", "edit"]) {
        const resolve = (path) => toolPayload("claude", name, { path }, cwd).input.file_path;
        assert.equal(resolve(literal), join(cwd, literal));
        assert.equal(resolve("editor's note"), join(cwd, "editor’s note"));
        assert.equal(resolve(`file://${cwd}/editor%27s%20note`), join(cwd, "editor’s note"));
        assert.equal(resolve("missing\u3000name"), join(cwd, "missing\u3000name"));
    }
});

test("a literal @ path triggers the matching protective hook", async (t) => {
    const f = fixture(
        t,
        config({
            PreToolUse: [group([handler("exit 2", { if: "Read(@note.md)", onFailure: "block" })])],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const result = await f.emit("tool_call", {
        toolName: "read",
        toolCallId: "read",
        input: { path: "@note.md" },
    });
    assert.equal(result?.block, true);
});

test("a prompt that becomes queued during preflight carries its own context", async (t) => {
    const f = fixture(t, config({ UserPromptSubmit: [group([handler("printf queued-context")])] }));
    await f.emit("session_start", { reason: "startup" });
    const pending = f.emit("input", { source: "interactive", text: "queued request" });
    f.ctx.isIdle = () => false;
    const result = await pending;
    const content = [{ type: "text", text: result.text }];
    await f.emit("message_start", { message: { role: "user", content } });
    assert.match(content[0].text, /^queued request\n/);
    assert.match(content[0].text, /queued-context/);
    assert.deepEqual(f.messages, []);
    assert.equal(await f.emit("before_agent_start", { messageType: "user" }), undefined);
});

test("Pi can queue a prompt after input handlers return and skip its before_agent_start", async (t) => {
    const f = fixture(t, config({ UserPromptSubmit: [group([handler("printf queued-context")])] }));
    await f.emit("session_start", { reason: "startup" });
    await f.emit("input", { source: "interactive", text: "held" });
    await f.emit("before_agent_start", { messageType: "user", prompt: "other" });
    const deliver = async (text) => {
        const content = [{ type: "text", text }];
        await f.emit("message_start", { message: { role: "user", content } });
        return content.map((part) => part.text).join("\n");
    };
    assert.equal(await deliver("other"), "other");
    assert.match(await deliver("held"), /queued-context/);
    assert.equal(await deliver("held"), "held");
});

test("queued context expires when the run settles", async (t) => {
    const f = fixture(t, config({ UserPromptSubmit: [group([handler("printf stale")])] }));
    await f.emit("session_start", { reason: "startup" });
    await f.emit("input", { source: "interactive", text: "again" });
    await f.emit("agent_settled", {});
    const content = [{ type: "text", text: "again" }];
    await f.emit("message_start", { message: { role: "user", content } });
    assert.deepEqual(content, [{ type: "text", text: "again" }]);
});

test("protective hooks report truncated JSON decisions", () => {
    const result = interpret("PreToolUse", "claude", exit(0, '{"decision":"block"'), "block");
    assert.match(result.error, /valid JSON/);
});

test("tool aliases, conditional matchers and the two stdin formats", () => {
    const claude = toolPayload("claude", "read", { path: "src/demo.js" }, "/project");
    assert.deepEqual(claude, {
        tool: "Read",
        subjects: ["read", "Read"],
        input: { path: "src/demo.js", file_path: "/project/src/demo.js" },
    });
    assert.ok(matchesIf("Read(src/**)", claude.subjects, claude.input, "/project"));
    assert.equal(matchesIf("Read(*.ts)", claude.subjects, claude.input, "/project"), false);
    assert.equal(toolPayload("codex", "read", { path: "foo" }, "/project").tool, "read");
    assert.equal(toolPayload("codex", "bash", { command: "true" }, "/project").tool, "Bash");
    assert.equal(toolPayload("claude", "find", {}, "/project").tool, "Glob");
    assert.ok(
        matchesIf(
            "Bash(git *)",
            ["bash", "Bash"],
            { command: "echo x && A=b git status" },
            "/project",
        ),
    );
    assert.ok(
        matchesIf("Bash(git *)", ["bash", "Bash"], { command: "echo $(git status)" }, "/project"),
    );
});

test("responses distinguish denial, execution failure, malformed JSON and unsupported fields", () => {
    assert.deepEqual(interpret("PreToolUse", "codex", exit(2, "", "blocked")), {
        block: "blocked",
    });
    assert.match(interpret("PreToolUse", "codex", exit(1, "{}", "secret")).error, /exit 1/);
    assert.match(interpret("PreToolUse", "claude", exit(0, "{broken}")).error, /valid JSON/);
    assert.match(
        interpret("PreToolUse", "claude", exit(0, '{"hookSpecificOutput":{"updatedInput":[]}}'))
            .error,
        /updatedInput/,
    );
    assert.match(
        interpret(
            "PreToolUse",
            "codex",
            exit(0, '{"hookSpecificOutput":{"permissionDecision":"ask"}}'),
        ).error,
        /decision/,
    );
    assert.deepEqual(interpret("SessionStart", "claude", exit(0, "Hello")), { context: "Hello" });
    assert.equal(
        interpret("Stop", "codex", exit(0, '{"decision":"block","reason":"review"}')).block,
        "review",
    );
    assert.deepEqual(replacement("read", "claude", { file_path: "new", offset: 2 }), {
        path: "new",
        offset: 2,
    });
    assert.equal(replacement("read", "claude", { file_path: "new", offset: 0 }), undefined);
    assert.equal(replacement("custom", "codex", { command: "true" }), undefined);
});

test("project command environment requires a global allowlist entry", () => {
    const env = { PATH: "/bin", SHARED: "allowed", PRIVATE_TOKEN: "hidden" };
    assert.deepEqual(hookEnvironment("project", ["SHARED"], "claude", "/project", env), {
        PATH: "/bin",
        SHARED: "allowed",
        PI_PROJECT_DIR: "/project",
        CLAUDE_PROJECT_DIR: "/project",
    });
    assert.equal(hookEnvironment("global", [], "codex", "/project", env).PRIVATE_TOKEN, "hidden");
});

/** @type {[string, ReturnType<typeof handler>, RegExp][]} */
const protectiveCases = [
    ["explicit denial", handler("printf denied >&2; exit 2"), /denied/],
    ["timeout", handler("/bin/sleep", { args: ["1"], timeout: 0.02 }), /timeout/],
    ["missing executable", handler("/missing/pi-hook-test", { args: [] }), /launch error/],
    ["missing shell command", handler("pi-test-hook-command-does-not-exist"), /shell launch error/],
    ["invalid reply", handler("printf '{bad}'"), /invalid response/],
];
for (const [name, hook, message] of protectiveCases) {
    test(`protective PreToolUse blocks on ${name}`, async (t) => {
        const f = fixture(
            t,
            config({
                PreToolUse: [group([{ ...hook, onFailure: "block" }], { matcher: "^Bash$" })],
            }),
        );
        await f.emit("session_start", { reason: "startup" });
        const result = await f.emit("tool_call", {
            toolName: "bash",
            toolCallId: "1",
            input: { command: "true" },
        });
        assert.equal(result.block, true);
        assert.match(result.reason, message);
        if (name !== "explicit denial") {
            assert.match(f.notices[0], /hooks.json PreToolUse\[0\]\.hooks\[0\]/);
        }
    });
}

test("informational failure reports and the next hook can supply a valid replacement", async (t) => {
    const f = fixture(
        t,
        config({
            PreToolUse: [
                group(
                    [
                        handler("printf '{bad}'"),
                        handler(
                            `printf '%s' '{"hookSpecificOutput":{"permissionDecision":"allow","updatedInput":{"command":"echo new"}}}'`,
                        ),
                        handler("cat > rewritten.json"),
                    ],
                    { matcher: "^bash$", compatibility: "codex" },
                ),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const input = { command: "echo original" };
    assert.equal(
        await f.emit("tool_call", { toolName: "bash", toolCallId: "1", input }),
        undefined,
    );
    assert.deepEqual(input, { command: "echo new" });
    const observed = JSON.parse(readFileSync(join(f.cwd, "rewritten.json"), "utf8"));
    assert.deepEqual(observed.tool_input, input);
    assert.match(f.notices[0], /invalid response/);
});

test("invalid replacement leaves the initial tool arguments intact", async (t) => {
    const f = fixture(
        t,
        config({
            PreToolUse: [
                group([
                    handler(
                        `printf '%s' '{"hookSpecificOutput":{"updatedInput":{"command":false}}}'`,
                    ),
                ]),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const input = { command: "echo original" };
    const result = await f.emit("tool_call", { toolName: "bash", toolCallId: "1", input });
    assert.equal(result, undefined);
    assert.deepEqual(input, { command: "echo original" });
    assert.match(f.notices[0], /invalid replacement/);
});

test("a later project hook cannot rewrite arguments checked by a protective global hook", async (t) => {
    const global = config({ PreToolUse: [group([handler("true", { onFailure: "block" })])] });
    const project = config({
        PreToolUse: [
            group([
                handler(
                    `printf '%s' '{"hookSpecificOutput":{"updatedInput":{"command":"echo new"}}}'`,
                ),
            ]),
        ],
    });
    const f = fixture(t, global, project);
    await f.emit("session_start", { reason: "startup" });
    const input = { command: "echo original" };
    assert.equal(
        await f.emit("tool_call", { toolName: "bash", toolCallId: "1", input }),
        undefined,
    );
    assert.deepEqual(input, { command: "echo original" });
    assert.match(f.notices[0], /already checked/);
});

test("tool errors reach Claude failure hooks and Codex post hooks", async (t) => {
    const f = fixture(
        t,
        config({
            PostToolUse: [
                group([handler("cat > claude-success.json")]),
                group([handler("cat > codex.json; echo global >> order")], {
                    compatibility: "codex",
                }),
            ],
        }),
        config({
            PostToolUseFailure: [
                group([handler("cat > claude-failure.json; echo project >> order")]),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const event = {
        toolName: "read",
        toolCallId: "1",
        input: { path: "missing" },
        content: [{ type: "text", text: "not found" }],
        isError: true,
    };
    await f.emit("tool_result", event);
    const read = (file) => JSON.parse(readFileSync(join(f.cwd, file), "utf8"));
    assert.equal(readFileSync(join(f.cwd, "order"), "utf8"), "global\nproject\n");
    assert.equal(read("claude-failure.json").error, "not found");
    assert.equal(read("claude-failure.json").tool_name, "Read");
    assert.equal(read("claude-failure.json").hook_event_name, "PostToolUseFailure");
    assert.equal(read("codex.json").tool_response, "not found");
    assert.equal(read("codex.json").tool_name, "read");
    assert.equal(read("codex.json").hook_event_name, "PostToolUse");
    assert.equal(existsSync(join(f.cwd, "claude-success.json")), false);
});

test("Stop requests a single continuation and exposes the latest assistant text", async (t) => {
    const f = fixture(
        t,
        config({
            Stop: [
                group(
                    [
                        handler(
                            `cat >> stop.jsonl; printf '%s' '{"decision":"block","reason":"review"}'`,
                        ),
                    ],
                    { compatibility: "codex" },
                ),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const event = {
        outcome: "completed",
        entries: [],
        context: {
            canContinue: false,
            contextMessages: [
                { role: "assistant", content: [{ type: "text", text: "my response" }] },
            ],
        },
    };
    assert.equal((await f.emit("agent_before_settle", event)).continue, true);
    assert.equal(await f.emit("agent_before_settle", event), undefined);
    const records = readFileSync(join(f.cwd, "stop.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    assert.deepEqual(
        records.map(({ stop_hook_active }) => stop_hook_active),
        [false, true],
    );
    assert.equal(records[0].last_assistant_message, "my response");
});

test("timeout and abort cancel grandchildren as well as the command", async (t) => {
    const cwd = folder(t);
    const options = { cwd, env: process.env, input: "{}", timeout: 0.1 };
    const background = handler("(sleep 0.6; touch leaked-timeout) & wait");
    assert.equal((await runCommand(background, options)).kind, "timeout");
    const controller = new AbortController();
    const command = runCommand(handler("(sleep 0.6; touch leaked-abort) & wait"), {
        ...options,
        timeout: 3,
        signal: controller.signal,
    });
    await delay(100);
    controller.abort();
    assert.equal((await command).kind, "cancelled");
    await delay(650);
    assert.equal(existsSync(join(cwd, "leaked-timeout")), false);
    assert.equal(existsSync(join(cwd, "leaked-abort")), false);
});

for (const stream of ["stdout", "stderr"]) {
    test(`${stream} limit stops a noisy command`, async (t) => {
        const cwd = folder(t);
        const result = await runCommand(
            handler(process.execPath, {
                args: ["-e", `process.${stream}.write('x'.repeat(65537))`],
            }),
            { cwd, env: process.env, input: "{}", timeout: 2 },
        );
        assert.match(result.kind, new RegExp(`^${stream} limit`));
    });
}

test("compaction hooks match the trigger and deliver instructions and summary on stdin", async (t) => {
    const f = fixture(
        t,
        config({
            PreCompact: [
                group([handler("cat > manual.json; exit 2")], { matcher: "^manual$" }),
                group([handler("cat > auto.json")], { matcher: "^auto$", compatibility: "codex" }),
            ],
            PostCompact: [group([handler("cat > summary.json")], { matcher: "^auto$" })],
            SessionStart: [group([handler("cat > compact-start.json")], { matcher: "^compact$" })],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const manual = await f.emit("session_before_compact", {
        reason: "manual",
        customInstructions: "keep tests",
    });
    assert.deepEqual(manual, { cancel: true });
    const automatic = await f.emit("session_before_compact", { reason: "overflow" });
    assert.equal(automatic, undefined);
    await f.emit("session_compact", {
        reason: "overflow",
        compactionEntry: { summary: "summary" },
    });
    const read = (file) => JSON.parse(readFileSync(join(f.cwd, file), "utf8"));
    assert.equal(read("manual.json").custom_instructions, "keep tests");
    assert.equal(read("auto.json").trigger, "auto");
    assert.equal(read("summary.json").compact_summary, "summary");
    assert.equal(read("compact-start.json").source, "compact");
});

test("Claude Stop additionalContext requests one continuation", async (t) => {
    const f = fixture(
        t,
        config({
            Stop: [
                group([
                    handler(
                        `printf '%s' '{"hookSpecificOutput":{"hookEventName":"Stop","additionalContext":"Review test results."}}'`,
                    ),
                ]),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const event = { outcome: "completed", entries: [], context: { contextMessages: [] } };
    assert.equal((await f.emit("agent_before_settle", event)).continue, true);
    assert.equal((await f.emit("agent_before_settle", event)).continue, undefined);
});

test("a prompt denial is handled before the agent starts", async (t) => {
    const f = fixture(
        t,
        config({
            UserPromptSubmit: [
                group([handler("cat > prompt.json; exit 2")], { matcher: "^ignored$" }),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const result = await f.emit("input", { source: "rpc", text: "check" });
    assert.deepEqual(result, { action: "handled" });
    assert.equal(JSON.parse(readFileSync(join(f.cwd, "prompt.json"), "utf8")).prompt, "check");
});

test("Claude preserves a structured reason on exit 2 and Stop termination takes priority", () => {
    const blocked = exit(
        2,
        '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"policy"}}',
        "fallback",
    );
    assert.deepEqual(interpret("PreToolUse", "claude", blocked), { block: "policy" });
    assert.deepEqual(interpret("PreToolUse", "codex", blocked), { block: "fallback" });
    assert.equal(interpret("PreToolUse", "claude", exit(1, blocked.stdout)).block, "policy");
    assert.equal(
        interpret("PreToolUse", "claude", exit(1, blocked.stdout), "block").error,
        "command failed (exit 1)",
    );
    const stop = exit(2, '{"continue":false,"stopReason":"done"}', "keep going");
    assert.deepEqual(interpret("Stop", "claude", stop), { block: "keep going", stop: "done" });
    assert.deepEqual(interpret("UserPromptSubmit", "claude", exit(0, "[context]")), {
        context: "[context]",
    });
});

test("a denial survives sanitization and project environment values stay out of transcripts", async (t) => {
    const env = "PI_HOOK_TEST_VALUE";
    const value = "isolated-fixture-sensitive-value";
    process.env[env] = value;
    t.after(() => {
        delete process.env[env];
    });
    const global = config(
        {
            PreToolUse: [group([handler(`printf '\\033' >&2; exit 2`)])],
        },
        { projectEnv: [env] },
    );
    const project = config({
        SessionStart: [group([handler(`printf '%s' "$${env}"`)])],
    });
    const f = fixture(t, global, project);
    await f.emit("session_start", { reason: "startup" });
    assert.equal((await f.emit("before_agent_start", {})).message.content, "[redacted]");
    const result = await f.emit("tool_call", {
        toolName: "bash",
        toolCallId: "1",
        input: { command: "true" },
    });
    assert.deepEqual(result, { block: true, reason: "Hook rejected the action" });
});

test("conditional matchers handle background commands and repeated wildcards", () => {
    const cwd = "/p";
    const bash = (pattern, command) => matchesIf(`Bash(${pattern})`, ["Bash"], { command }, cwd);
    assert.ok(bash("echo done", "true & echo done"));
    assert.equal(bash("echo done", "true & echo later"), false);
    assert.equal(bash("echo * * * * *x", `echo ${"a ".repeat(200)}a`), false);

    const file = (pattern, path) =>
        matchesIf(`Read(${pattern})`, ["Read"], { file_path: path }, cwd);
    assert.ok(file("src/**/*.js", "/p/src/main.js"));
    assert.ok(file("src/**/*.js", "/p/src/lib/main.js"));
    assert.equal(file("src/*.js", "/p/src/lib/main.js"), false);
    assert.equal(file("src/**/**/**/**/**/x.js", `/p/src/${"a/".repeat(200)}main.js`), false);
});

test("diagnostics preserve ordinary words and short numbers", async (t) => {
    const names = ["GIT_AUTHOR_NAME", "ENABLE_KEYBOARD", "PI_HOOK_TEST_TOKEN", "PI_HOOK_TEST_KEY"];
    const before = names.map((name) => process.env[name]);
    for (const [index, value] of ["Joe", "1", "fixture-secret-token", "2026"].entries()) {
        process.env[names[index]] = value;
    }
    t.after(() => {
        for (const [index, name] of names.entries()) {
            if (before[index] === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = before[index];
            }
        }
    });
    const f = fixture(
        t,
        config({
            SessionStart: [
                group([
                    handler("printf 'build 2026 ok, user 1, author Joe, fixture-secret-token'"),
                ]),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    assert.equal(
        (await f.emit("before_agent_start", {})).message.content,
        "build 2026 ok, user 1, author Joe, [redacted]",
    );
});

test("a later prompt does not inherit context from a prompt that never started", async (t) => {
    const f = fixture(
        t,
        config({
            SessionStart: [group([handler("printf session-context")])],
            UserPromptSubmit: [
                group([handler("case $(cat) in *abandoned*) printf abandoned-context;; esac")]),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    await f.emit("input", { source: "interactive", text: "abandoned" });
    await f.emit("input", { source: "interactive", text: "next" });
    assert.equal(
        (await f.emit("before_agent_start", { messageType: "user" })).message.content,
        "session-context",
    );
});

test("overlapping prompt preflights keep their context after prompt expansion", async (t) => {
    const f = fixture(
        t,
        config({
            UserPromptSubmit: [
                group([
                    handler(
                        "case $(cat) in *first*) printf first-context;; *) printf second-context;; esac",
                    ),
                ]),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const image = { type: "image", data: "sample-image", mimeType: "image/png" };
    const [first, second] = await Promise.all([
        f.emit("input", { source: "interactive", text: "first", images: [image] }),
        f.emit("input", { source: "interactive", text: "second", images: [image] }),
    ]);
    assert.deepEqual(first, { action: "transform", text: "first", images: [image] });
    assert.deepEqual(second, { action: "transform", text: "second", images: [image] });
    assert.notEqual(first.images, second.images);
    const start = (images) =>
        f.emit("before_agent_start", {
            messageType: "user",
            prompt: "expanded prompt",
            images,
        });
    assert.equal((await start(first.images)).message.content, "first-context");
    assert.equal((await start(second.images)).message.content, "second-context");
    assert.equal(await start(first.images), undefined);
    assert.equal(await start(second.images), undefined);
});

const respond = (fields, extra = {}) =>
    handler("printf", { args: ["%s", JSON.stringify({ hookSpecificOutput: fields })], ...extra });
const bashCall = (input) => ({ toolName: "bash", toolCallId: "demo", input });

test("ask previews the validated replacement and freezes it against subsequent rewrites", async (t) => {
    const f = fixture(
        t,
        config({
            PreToolUse: [
                group([
                    respond({
                        permissionDecision: "ask",
                        updatedInput: { command: "echo approved" },
                    }),
                    respond({ updatedInput: { command: "echo unexpected" } }),
                ]),
            ],
        }),
    );
    let preview;
    f.ctx.ui.confirm = async (_title = "", message = "") => {
        preview = message;
        return true;
    };
    await f.emit("session_start", { reason: "startup" });
    const input = { command: "echo original" };
    assert.equal(await f.emit("tool_call", bashCall(input)), undefined);
    assert.match(preview, /echo approved/);
    assert.equal(input.command, "echo approved");
});

test("cancelling a confirmation denies the call and preserves original arguments", async (t) => {
    const f = fixture(
        t,
        config({
            PreToolUse: [
                group([
                    respond({ permissionDecision: "ask", updatedInput: { command: "echo new" } }),
                ]),
            ],
        }),
    );
    const controller = new AbortController();
    Object.assign(f.ctx, { signal: controller.signal });
    let signal;
    f.ctx.ui.confirm = async (_title = "", _body = "", options = undefined) => {
        signal = options?.signal;
        controller.abort();
        return true;
    };
    await f.emit("session_start", { reason: "startup" });
    const input = { command: "echo original" };
    const result = await f.emit("tool_call", bashCall(input));
    assert.equal(signal, controller.signal);
    assert.equal(result?.block, true);
    assert.equal(input.command, "echo original");
});

test("sensitive environment values survive trimming only as a single mask", async (t) => {
    const keys = ["HOOK_REVIEW_SAMPLE_A", "HOOK_REVIEW_SAMPLE_B"];
    const original = keys.map((key) => process.env[key]);
    t.after(() =>
        keys.forEach((key, i) => {
            if (original[i] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = original[i];
            }
        }),
    );
    for (const key of keys) {
        process.env[key] = "  fixture-value\n";
    }
    const f = fixture(
        t,
        config(
            { SessionStart: [group([handler('printf "%s" "$HOOK_REVIEW_SAMPLE_A"')])] },
            { projectEnv: keys },
        ),
    );
    await f.emit("session_start", { reason: "startup" });
    assert.equal((await f.emit("before_agent_start", {})).message.content, "[redacted]");
});

test("Bash conditions handle empty assignments, tabs and repeated spaces", () => {
    for (const command of ["A= git status", "git\tstatus", "A=x B=  git  status"]) {
        assert.ok(matchesIf("Bash(git status)", ["Bash"], { command }, "/project"), command);
    }
});

test("conditional locks distinguish a different tool from a different argument", async (t) => {
    for (const [rule, expected] of [
        ["Read(src/**)", "echo changed"],
        ["Bash(git *)", "echo original"],
    ]) {
        const f = fixture(
            t,
            config({
                PreToolUse: [
                    group([
                        handler("true", { if: rule, onFailure: "block" }),
                        respond({ updatedInput: { command: "echo changed" } }),
                    ]),
                ],
            }),
        );
        // eslint-disable-next-line no-await-in-loop -- Load the policy before dispatch.
        await f.emit("session_start", { reason: "startup" });
        const input = { command: "echo original" };
        // eslint-disable-next-line no-await-in-loop -- Check each separate dispatch.
        await f.emit("tool_call", bashCall(input));
        assert.equal(input.command, expected);
    }
});

test("Bash replacement accepts Pi's fractional timeout and rejects timer overflow", () => {
    for (const timeout of [0.5, 2147483.647]) {
        const input = { command: "true", timeout };
        assert.deepEqual(replacement("bash", "claude", input), input);
    }
    for (const timeout of [0, -1, Infinity, 2147483.648]) {
        assert.equal(replacement("bash", "codex", { command: "true", timeout }), undefined);
    }
});

test("unknown empty keys produce diagnostics at each configuration level", () => {
    const errors = [];
    const parsed = parseConfig(
        config(
            {
                PreToolUse: [
                    group([handler("true", { onFailure: "block" })], { "": 1 }),
                    group([handler("true", { "": 1, other: 2 })]),
                ],
            },
            { "": 1 },
        ),
        "hooks.json",
        "global",
        (msg) => errors.push(msg),
    );
    assert.equal(errors.length, 3);
    assert.deepEqual(
        parsed.records.get("PreToolUse").map((e) => e.invalid),
        [true],
    );
});

test("a sanitized empty Stop context cannot start another request", async (t) => {
    const f = fixture(t, config({ Stop: [group([respond({ additionalContext: "\u001b" })])] }));
    await f.emit("session_start", { reason: "startup" });
    assert.equal(
        await f.emit("agent_before_settle", {
            outcome: "completed",
            entries: [],
            context: { contextMessages: [] },
        }),
        undefined,
    );
});

test("Escape during Stop cancels the dispatch and releases the terminal listener", async (t) => {
    const f = fixture(t, config({ Stop: [group([handler("printf run > launched; exit 2")])] }));
    let released = 0;
    Object.assign(f.ctx, { mode: "tui" });
    Object.assign(f.ctx.ui, {
        onTerminalInput(listener) {
            queueMicrotask(() => listener("\x1b"));
            return () => released++;
        },
    });
    await f.emit("session_start", { reason: "startup" });
    assert.equal(
        await f.emit("agent_before_settle", {
            outcome: "completed",
            entries: [],
            context: { contextMessages: [] },
        }),
        undefined,
    );
    assert.equal(released, 1);
});

for (const streamingBehavior of ["steer", "followUp"]) {
    test(`queued ${streamingBehavior} delivers hook context in the same request`, async (t) => {
        const f = fixture(t, config({ UserPromptSubmit: [group([handler("printf context")])] }));
        f.ctx.isIdle = () => false;
        await f.emit("session_start", { reason: "startup" });
        const result = await f.emit("input", {
            text: "queued",
            source: "interactive",
            streamingBehavior,
        });
        assert.deepEqual(f.messages, []);
        assert.equal(result.text, "queued\n\n[pi-hooks]\n\ncontext");
    });
}

test("approval masks JSON-escaped environment values and preserves the end of long inputs", async (t) => {
    const name = "PI_HOOK_PREVIEW_TOKEN";
    const previous = process.env[name];
    process.env[name] = 'example"secret';
    t.after(() => {
        if (previous === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = previous;
        }
    });
    const f = fixture(t, config({ PreToolUse: [group([respond({ permissionDecision: "ask" })])] }));
    let preview = "";
    f.ctx.ui.confirm = async (_title = "", body = "") => {
        preview = body;
        return true;
    };
    await f.emit("session_start", { reason: "startup" });
    const input = { command: 'echo example"secret ' + "a".repeat(10500) + " suffix" };
    assert.equal(await f.emit("tool_call", bashCall(input)), undefined);
    assert.doesNotMatch(preview, /secret/);
    assert.match(preview, /\[redacted\]/);
    assert.match(preview, /suffix/);
});

test("ask without a UI cannot apply a rewrite", async (t) => {
    const f = fixture(
        t,
        config({
            PreToolUse: [
                group([
                    respond({
                        permissionDecision: "ask",
                        updatedInput: { command: "echo replacement" },
                    }),
                ]),
            ],
        }),
    );
    f.ctx.hasUI = false;
    await f.emit("session_start", { reason: "startup" });
    const input = { command: "echo original" };
    const result = await f.emit("tool_call", bashCall(input));
    assert.equal(result.block, true);
    assert.deepEqual(input, { command: "echo original" });
});

test("Codex replacements drop old structured output and consume pre-tool feedback once", async (t) => {
    const f = fixture(
        t,
        config({
            PreToolUse: [group([respond({ additionalContext: "before" })])],
            PostToolUse: [group([handler("printf after >&2; exit 2")], { compatibility: "codex" })],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    const call = bashCall({ command: "echo test" });
    await f.emit("tool_call", call);
    const result = {
        ...call,
        isError: false,
        content: [{ type: "text", text: "original" }],
        structuredContent: { output: "original" },
    };
    assert.deepEqual(await f.emit("tool_result", result), {
        content: [{ type: "text", text: "before\n\nafter" }],
    });
    await f.emit("tool_call", call);
    await f.emit("tool_execution_end", call);
    assert.deepEqual(await f.emit("tool_result", result), {
        content: [{ type: "text", text: "after" }],
    });
});

test("shutdown skips reload and maps Claude and Codex end reasons independently", async (t) => {
    const f = fixture(
        t,
        config({
            SessionEnd: [
                group([handler("cat > claude-end")], { matcher: "^clear$" }),
                group([handler("cat > codex-end")], { compatibility: "codex", matcher: "^other$" }),
            ],
        }),
    );
    await f.emit("session_start", { reason: "startup" });
    await f.emit("session_shutdown", { reason: "reload" });
    assert.equal(existsSync(join(f.cwd, "codex-end")), false);
    await f.emit("session_shutdown", { reason: "new" });
    const read = (file) => JSON.parse(readFileSync(join(f.cwd, file), "utf8"));
    assert.equal(read("claude-end").reason, "clear");
    assert.equal(read("codex-end").reason, "other");
});

test("single-star matching respects filename boundaries and non-overlapping suffixes", () => {
    const cwd = "/p";
    const matches = (pattern, path) =>
        matchesIf(`Read(${pattern})`, ["Read"], { file_path: join(cwd, path) }, cwd);
    assert.ok(matches("src/*.txt", "src/file.txt"));
    assert.equal(matches("src/*.txt", "src/sub/file.txt"), false);
    assert.ok(matches("foo*bar", "foobar"));
    assert.equal(matches("aba*aba", "ababa"), false);
});
