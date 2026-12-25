import assert from "node:assert/strict";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseConfig } from "../src/config.js";
import { registerHooks } from "../src/extension.js";

function fixture(t) {
    const cwd = mkdtempSync(join(tmpdir(), "pi-hook-controls-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const agent = join(cwd, "agent");
    mkdirSync(agent);
    mkdirSync(join(cwd, ".pi"));
    const globalFile = join(agent, "hooks.json");
    const projectFile = join(cwd, ".pi/hooks.json");
    const notices = [];
    const handlers = new Map();
    let command;
    let trusted = true;
    const ctx = {
        cwd,
        hasUI: true,
        isProjectTrusted: () => trusted,
        ui: { notify: (text) => notices.push(text) },
        sessionManager: { getSessionId: () => "demo", getSessionFile: () => undefined },
    };
    registerHooks(
        {
            on(type, fn) {
                assert.ok(!handlers.has(type), "duplicate subscription: " + type);
                handlers.set(type, fn);
                return () => handlers.delete(type);
            },
            registerCommand(name, options) {
                assert.equal(name, "hooks");
                command = options.handler;
            },
        },
        { getAgentDir: () => agent, projectDir: ".pi", approveProjectHooks: () => true },
    );
    const emit = (type, event = {}) => handlers.get(type)(event, ctx);
    return {
        cwd,
        agent,
        globalFile,
        projectFile,
        handlers,
        notices,
        emit,
        trust(value) {
            trusted = value;
        },
        load: () => emit("session_start", { reason: "reload" }),
        async run(args = "") {
            await command(args, ctx);
            return notices.at(-1);
        },
    };
}
const cmd = (command, extra = {}) => ({ type: "command", command, ...extra });
const write = (file, hooks) => writeFileSync(file, JSON.stringify({ version: 1, hooks }));
const tool = { toolName: "bash", toolCallId: "1", input: { command: "private input" } };

test("status, trace and session toggles honor config and never print payloads", async (t) => {
    const f = fixture(t);
    write(f.globalFile, {
        PreToolUse: [
            { matcher: "^Read$", hooks: [cmd("false")] },
            {
                hooks: [
                    cmd("touch executed", {
                        enabled: false,
                        id: "check",
                        description: "Local check",
                    }),
                    cmd("touch executed", { enabled: false, id: "other" }),
                ],
            },
        ],
    });
    const before = readFileSync(f.globalFile, "utf8");
    await f.load();
    assert.match(await f.run(), /check · claude · off · Local check/);
    await f.emit("tool_call", tool);
    assert.ok(!existsSync(join(f.cwd, "executed")));
    await f.run("trace on");
    await f.run("enable check");
    await f.run("enable other");
    await f.emit("tool_call", tool);
    assert.ok(existsSync(join(f.cwd, "executed")));
    assert.match(await f.run(), /ok · [\d.]+ ms/);
    assert.match(f.notices.join("\n"), /skipped: matcher/);
    assert.match(f.notices.join("\n"), /skipped: duplicate/);
    assert.doesNotMatch(f.notices.join("\n"), /touch executed|private input/);
    await f.run("trace off");
    const count = f.notices.length;
    await f.emit("tool_call", tool);
    assert.equal(f.notices.length, count);
    await f.load();
    assert.match(await f.run(), /check · claude · off/);
    assert.equal(readFileSync(f.globalFile, "utf8"), before);
});

test("Stop registers only while enabled, including repeated reloads", async (t) => {
    const f = fixture(t);
    await f.load();
    assert.ok(!f.handlers.has("agent_before_settle"));
    write(f.globalFile, { Stop: [{ hooks: [cmd("true", { id: "review" })] }] });
    await f.load();
    await f.load();
    assert.ok(f.handlers.has("agent_before_settle"));
    await f.run("disable review");
    assert.ok(!f.handlers.has("agent_before_settle"));
    await f.run("enable global:Stop[0].hooks[0]");
    assert.ok(f.handlers.has("agent_before_settle"));
});

test("doctor rereads files, checks executable paths and policies without running commands", async (t) => {
    const f = fixture(t);
    await f.load();
    const check = cmd("touch marker", { id: "check" });
    write(f.globalFile, {
        PreToolUse: [
            {
                hooks: [
                    check,
                    check,
                    { ...check, onFailure: "block" },
                    cmd("/missing/command", { args: [] }),
                    cmd("printf", { args: ["ok"] }),
                ],
            },
        ],
    });
    const result = await f.run("doctor");
    assert.match(result, /ambiguous id/);
    assert.match(result, /duplicate handler/);
    assert.match(result, /conflicting failure/);
    assert.match(result, /executable missing/);
    assert.doesNotMatch(result, /hooks\[4\]: executable/);
    assert.equal(existsSync(join(f.cwd, "marker")), false);
    await f.load();
    assert.match(await f.run("disable check"), /Ambiguous/);
    writeFileSync(f.globalFile, "{broken");
    assert.match(await f.run("doctor"), /invalid JSON/);
    writeFileSync(f.projectFile, "{broken");
    f.trust(false);
    assert.doesNotMatch(await f.run("doctor"), /\.pi\/hooks.json/);
});

test("project change notices compare approved configurations and store only fingerprints", async (t) => {
    const f = fixture(t);
    const dir = join(f.agent, "hooks-state");
    write(f.projectFile, { SessionStart: [{ hooks: [cmd("echo sensitive-argument")] }] });
    f.trust(false);
    await f.load();
    assert.equal(existsSync(dir), false);
    f.trust(true);
    await f.load();
    assert.match(await f.run("changes"), /No project changes/);
    assert.doesNotMatch(
        readFileSync(join(dir, readdirSync(dir)[0]), "utf8"),
        /sensitive-argument|echo/,
    );
    write(f.projectFile, { SessionStart: [{ hooks: [cmd("true"), cmd("false")] }] });
    await f.load();
    assert.match(f.notices.at(-1), /Project hooks changed/);
    const changes = await f.run("changes");
    assert.match(changes, /changed SessionStart/);
    assert.match(changes, /added SessionStart/);
    write(f.projectFile, {});
    await f.load();
    assert.match(await f.run("changes"), /removed SessionStart/);
    await f.load();
    assert.match(await f.run("changes"), /No project changes/);
});

test("handler metadata and schema agree, invalid protective commands remain blocking", async (t) => {
    const schema = JSON.parse(
        readFileSync(new URL("../hooks.schema.json", import.meta.url), "utf8"),
    );
    const props = schema.$defs.command.properties;
    assert.equal(props.enabled.default, true);
    assert.equal(props.description.type, "string");
    for (const id of ["local_1", "x".repeat(64), "", "x".repeat(65), "two words"]) {
        const errors = [];
        parseConfig(
            { hooks: { Stop: [{ hooks: [cmd("true", { id })] }] } },
            "sample",
            "global",
            (m) => errors.push(m),
        );
        assert.equal(errors.length === 0, new RegExp(props.id.pattern).test(id));
    }
    const f = fixture(t);
    write(f.globalFile, {
        PreToolUse: [{ hooks: [cmd("true", { onFailure: "block", enabled: "false" })] }],
    });
    await f.load();
    assert.match(await f.run("disable global:PreToolUse[0].hooks[0]"), /Cannot toggle/);
    assert.equal((await f.emit("tool_call", tool)).block, true);
});

test("deleting an approved project file reports removed commands only once", async (t) => {
    const f = fixture(t);
    write(f.projectFile, { Stop: [{ hooks: [cmd("true")] }] });
    await f.load();
    rmSync(f.projectFile);
    await f.load();
    assert.match(await f.run("changes"), /removed Stop/);
    await f.load();
    assert.match(await f.run("changes"), /No project changes/);
});

test("doctor validates paused files without activating their handlers", async (t) => {
    const f = fixture(t);
    writeFileSync(
        f.globalFile,
        JSON.stringify({
            disableAllHooks: true,
            hooks: { Stop: [{ hooks: [cmd("echo ignored", { timeout: -1 })] }] },
        }),
    );
    await f.load();
    assert.match(await f.run("doctor"), /timeout/);
    assert.ok(!f.handlers.has("agent_before_settle"));
});

test("trace shows both the configured failure policy and the final decision", async (t) => {
    const f = fixture(t);
    write(f.globalFile, { PreToolUse: [{ hooks: [cmd("exit 1", { onFailure: "block" })] }] });
    await f.load();
    await f.run("trace on");
    assert.equal((await f.emit("tool_call", tool)).block, true);
    assert.match(f.notices.join("\n"), /failed.*onFailure=block/);
    assert.match(f.notices.at(-1), /PreToolUse.*blocked/);
});

test("project changes identify affected fields without exposing their values", async (t) => {
    const f = fixture(t);
    write(f.projectFile, { Stop: [{ hooks: [cmd("printf", { args: ["old"] })] }] });
    await f.load();
    write(f.projectFile, {
        Stop: [{ hooks: [cmd("printf", { args: ["new-value"], timeout: 5 })] }],
    });
    await f.load();
    const changes = await f.run("changes");
    assert.match(changes, /args/);
    assert.match(changes, /timeout/);
    assert.doesNotMatch(changes, /new-value/);
});
