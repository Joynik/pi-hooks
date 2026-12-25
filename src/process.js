import { spawn } from "node:child_process";

const outputLimit = 64 * 1024;
const baseEnv = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM"];

export function hookEnvironment(scope, allow, mode, cwd, parent = process.env) {
    const env =
        scope === "global"
            ? { ...parent }
            : Object.fromEntries(
                  [...baseEnv, ...allow]
                      .filter((name) => Object.hasOwn(parent, name))
                      .map((name) => [name, parent[name]]),
              );
    env.PI_PROJECT_DIR = cwd;
    if (mode === "claude") {
        env.CLAUDE_PROJECT_DIR = cwd;
    }
    return env;
}

export function expand(value, env) {
    return value.replace(
        /\$\{(PI_PROJECT_DIR|CLAUDE_PROJECT_DIR)\}/g,
        (text, name) => env[name] ?? text,
    );
}

// Shell and explicit argv execution adapted from @cheetahbyte/pi-hooks.
/**
 * @param {{command: string, args?: string[], shell?: string}} hook
 * @param {{cwd: string, env: NodeJS.ProcessEnv, input: string, timeout: number, signal?: AbortSignal}} options
 */
export function runCommand(hook, { cwd, env, input, timeout, signal }) {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            return resolve({ kind: "cancelled" });
        }
        if (process.platform === "win32") {
            return resolve({ kind: "unsupported platform" });
        }

        const command = hook.args
            ? expand(hook.command, env)
            : hook.shell === "bash"
              ? "/bin/bash"
              : "/bin/sh";
        const args = hook.args ? hook.args.map((arg) => expand(arg, env)) : ["-c", hook.command];
        let child;
        try {
            child = spawn(command, args, {
                cwd,
                env,
                detached: true,
                stdio: ["pipe", "pipe", "pipe"],
            });
        } catch {
            return resolve({ kind: "launch error" });
        }

        let failure;
        const stdout = [];
        const stderr = [];
        function killGroup() {
            if (!child.pid) {
                return;
            }
            try {
                process.kill(-child.pid, "SIGKILL");
            } catch {
                child.kill("SIGKILL");
            }
        }
        function fail(kind) {
            if (failure) {
                return;
            }
            failure = kind;
            killGroup();
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
        }
        function abort() {
            fail("cancelled");
        }
        function capture(stream, chunks, name) {
            let size = 0;
            stream.on("error", () => fail(`${name} stream error`));
            stream.on("data", (chunk) => {
                size += chunk.length;
                if (size > outputLimit) {
                    fail(`${name} limit exceeded (64 KiB)`);
                } else if (!failure) {
                    chunks.push(chunk);
                }
            });
        }
        capture(child.stdout, stdout, "stdout");
        capture(child.stderr, stderr, "stderr");
        const timer = setTimeout(() => fail("timeout"), Math.max(1, timeout * 1000));
        signal?.addEventListener("abort", abort, { once: true });
        child.on("error", () => fail("launch error"));
        child.on("close", (code) => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            // Hooks are synchronous. Reap descendants that closed their inherited pipes.
            if (failure) {
                return resolve({ kind: failure });
            }
            killGroup();
            if (code === null) {
                return resolve({ kind: "terminated by signal" });
            }
            if (!hook.args && [126, 127].includes(code)) {
                return resolve({ kind: `shell launch error (exit ${code})` });
            }
            return resolve({
                kind: "exit",
                code,
                stdout: Buffer.concat(stdout).toString("utf8").trim(),
                stderr: Buffer.concat(stderr).toString("utf8").trim(),
            });
        });
        child.stdin.on("error", (error) => {
            if (error.code !== "EPIPE") {
                fail("stdin stream error");
            }
        });
        child.stdin.end(`${input}\n`);
    });
}
