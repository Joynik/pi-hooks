import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
    createAgentSession,
    createReadTool,
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";

import piHooks from "../src/index.js";
import { toolPayload } from "../src/protocol.js";

test("Claude fallback matches the file actually opened by Pi", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-hooks-path-"));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    const file = join(cwd, "editor’s note.txt");
    writeFileSync(file, "actual file");
    const input = { path: "editor's\u00a0note.txt" };
    const result = await createReadTool(cwd).execute("read", input);
    assert.equal(result.structuredContent, "actual file");
    assert.equal(toolPayload("claude", "read", input, cwd).input.file_path, file);
});

test("Pi delivers steer and followUp context without a separate model request", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-hooks-session-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    let session;
    let modelRuntime;
    try {
        process.env.PI_CODING_AGENT_DIR = cwd;
        writeFileSync(
            join(cwd, "hooks.json"),
            JSON.stringify({
                hooks: {
                    UserPromptSubmit: [
                        { hooks: [{ type: "command", command: "printf hook-note" }] },
                    ],
                },
            }),
        );
        const settingsManager = SettingsManager.inMemory();
        modelRuntime = await ModelRuntime.create({
            authPath: join(cwd, "auth.json"),
            modelsPath: null,
            modelsStorePath: join(cwd, "models"),
            allowModelNetwork: false,
            refreshOnCreate: false,
        });
        const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        modelRuntime.registerProvider("offline", {
            api: "openai-completions",
            baseUrl: "https://example.invalid",
            apiKey: "fixture",
            models: [
                {
                    id: "local",
                    name: "local",
                    reasoning: false,
                    input: ["text"],
                    cost,
                    contextWindow: 128000,
                    maxTokens: 1000,
                },
            ],
        });
        const loader = new DefaultResourceLoader({
            cwd,
            agentDir: cwd,
            settingsManager,
            noExtensions: true,
            noSkills: true,
            noPromptTemplates: true,
            noThemes: true,
            noContextFiles: true,
            extensionFactories: [piHooks],
        });
        await loader.reload();
        const result = await createAgentSession({
            cwd,
            agentDir: cwd,
            modelRuntime,
            settingsManager,
            model: modelRuntime.getModel("offline", "local"),
            resourceLoader: loader,
            sessionManager: SessionManager.inMemory(cwd),
            noTools: "all",
        });
        session = result.session;
        const errors = [];
        await session.bindExtensions({ onError: (e) => errors.push(e.error) });
        const requests = [];
        session.agent.streamFunction = async (_model, context) => {
            requests.push(
                context.messages.filter((m) => m.role === "user").map((m) => m.content[0].text),
            );
            if (requests.length === 1) {
                await session.steer("steering");
                await session.followUp("next");
            }
            return {
                async *[Symbol.asyncIterator]() {
                    yield { type: "done" };
                },
                result: async () => ({
                    role: "assistant",
                    provider: "offline",
                    model: "local",
                    api: "openai-completions",
                    timestamp: Date.now(),
                    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
                    content: [{ type: "text", text: "answer" }],
                    stopReason: "stop",
                }),
            };
        };
        await session.prompt("first");
        assert.deepEqual(errors, []);
        assert.equal(session.agent.state.errorMessage, undefined);
        assert.equal(requests.length, 3);
        assert.deepEqual(requests[0], ["first", "hook-note"]);
        assert.equal(requests[1].at(-1), "steering\n\n[pi-hooks]\n\nhook-note");
        assert.equal(requests[2].at(-1), "next\n\n[pi-hooks]\n\nhook-note");
    } finally {
        session?.dispose();
        await modelRuntime?.dispose();
        if (previous === undefined) {
            delete process.env.PI_CODING_AGENT_DIR;
        } else {
            process.env.PI_CODING_AGENT_DIR = previous;
        }
        rmSync(cwd, { recursive: true, force: true });
    }
});
