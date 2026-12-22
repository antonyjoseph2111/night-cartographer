import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { InMemorySubagentSessionStore } from "@future-agi/omega-core";
import { tempDir } from "../test-helpers.js";
import { omegaTirionRunner, processGroupSandbox, tirionEnv } from "./runner.js";

describe("tirionEnv", () => {
  it("withholds orchestrator secrets and config vars while keeping provider vars and extras", () => {
    expect(
      tirionEnv(
        {
          PATH: "/bin",
          GEMINI_API_KEY: "provider-key",
          GITHUB_TOKEN: "g",
          GITHUB_API_URL: "https://api.example",
          SONAR_TOKEN: "s",
          SONAR_ORGANIZATION: "org",
          SONAR_PROJECT_KEY: "proj",
          SONAR_HOST_URL: "https://sonar.example",
          DISCORD_WEBHOOK_URL: "https://discord.example/webhook",
          OMEGA_HOME: "/home/u/.omega",
          NIGHTSHIFT_GIT_BIN: "/usr/bin/git",
          NIGHTSHIFT_TZ: "UTC",
          NIGHTSHIFT_RUN_HOURS: "7",
        },
        { A: "1" },
      ),
    ).toEqual({ PATH: "/bin", GEMINI_API_KEY: "provider-key", A: "1" });
  });
});

describe("processGroupSandbox", () => {
  it("runs the command with the extra env, without the tokens, and reports the raw exit", async () => {
    const exits: unknown[] = [];
    const sandbox = processGroupSandbox(join(tempDir(), "p.pid"), (run) => void exits.push(run));
    process.env["GITHUB_TOKEN"] = "leak-me-not";
    try {
      const result = await sandbox.run({ command: "/bin/sh", args: ["-c", 'echo "$X:${GITHUB_TOKEN:-none}"; exit 4'], env: { X: "x" }, cwd: tempDir() });
      expect(result).toEqual({ exitCode: 4, stdout: "x:none\n", stderr: "", timedOut: false, cancelled: false });
    } finally {
      delete process.env["GITHUB_TOKEN"];
    }
    expect(exits).toEqual([{ exitCode: 4, signal: null, stdout: "x:none\n", stderr: "" }]);
  });

  it("kills the group at the timeout", async () => {
    const sandbox = processGroupSandbox(join(tempDir(), "p.pid"), () => undefined);
    const result = await sandbox.run({ command: "/bin/sh", args: ["-c", "sleep 5"], timeoutMs: 50 });
    expect(result).toMatchObject({ exitCode: 137, timedOut: true });
  });

  it("refuses file operations", async () => {
    const sandbox = processGroupSandbox("/x.pid", () => undefined);
    await expect(sandbox.readFile("a")).rejects.toThrow("does not read files");
    await expect(sandbox.writeFile("a", "")).rejects.toThrow("does not write files");
    await expect(sandbox.listFiles("a")).rejects.toThrow("does not list files");
  });
});

describe("omegaTirionRunner", () => {
  it("records each run as an Omega subagent session under the supervisor id", async () => {
    const store = new InMemorySubagentSessionStore();
    const run = omegaTirionRunner({ supervisorId: "nightshift-test", store });
    const result = await run({ bin: "/bin/sh", args: ["-c", "echo hi"], pidFile: join(tempDir(), "p.pid"), task: "say hi", timeoutMs: 5000 });
    expect(result).toMatchObject({ exitCode: 0, stdout: "hi\n" });
    const [session] = await store.list();
    expect(session).toMatchObject({ id: result.omegaSessionId, supervisorId: "nightshift-test", status: "succeeded", task: "say hi" });
  });

  it("applies a default timeout when timeoutMs is omitted", async () => {
    const store = new InMemorySubagentSessionStore();
    const run = omegaTirionRunner({ supervisorId: "nightshift-test-default-timeout", store });
    const result = await run({ bin: "/bin/sh", args: ["-c", "echo ok"], pidFile: join(tempDir(), "p.pid"), task: "say ok" });
    expect(result).toMatchObject({ exitCode: 0, stdout: "ok\n" });
    const [session] = await store.list();
    expect(session?.status).toBe("succeeded");
  });

  it("throws when the program cannot start", async () => {
    const run = omegaTirionRunner({ supervisorId: "nightshift-test-2" });
    await expect(run({ bin: "/no/such/tirion", args: [], pidFile: join(tempDir(), "p.pid"), task: "t" })).rejects.toThrow("tirion did not start");
  });
});
