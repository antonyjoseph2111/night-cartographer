import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Where a running step records its Tirion process group, so a restarted worker can kill it. */
export function pidFilePath(stateDir: string, idempotencyKey: string): string {
  return join(stateDir, `tirion-${idempotencyKey.replace(/[^A-Za-z0-9._-]/g, "_")}.pid`);
}

/** SIGKILLs a whole process group. Returns false when no such group exists. */
export function killGroup(pgid: number): boolean {
  try {
    process.kill(-pgid, "SIGKILL");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Parses a pid file's content: a positive integer, else undefined. */
export function parsePid(content: string): number | undefined {
  const pid = Number(content.trim());
  return Number.isInteger(pid) && pid > 1 ? pid : undefined;
}

/** Kills the process group a pid file names (left by a killed worker) and removes the file. */
export function killRecordedGroup(pidFile: string): boolean {
  if (!existsSync(pidFile)) return false;
  const pid = parsePid(readFileSync(pidFile, "utf8"));
  const killed = pid === undefined ? false : killGroup(pid);
  rmSync(pidFile, { force: true });
  return killed;
}

export interface GroupRun {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunInGroupOptions {
  readonly bin: string;
  readonly args: readonly string[];
  /** Records the group id here while the process runs. */
  readonly pidFile?: string;
  /** Aborting kills the whole process group. */
  readonly signal?: AbortSignal;
  /** The child's whole environment; default this process's. */
  readonly env?: NodeJS.ProcessEnv;
  /** The child's working directory; default this process's. */
  readonly cwd?: string;
}

/**
 * Runs a command as the leader of its own process group. The group is SIGKILLed when `signal`
 * aborts or when this process exits (including `process.exit` from a SIGTERM/SIGINT handler).
 * A SIGKILL of this process cannot run any hook: the pid file lets the next worker kill the group.
 */
export function runInGroup(options: RunInGroupOptions): Promise<GroupRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.bin, [...options.args], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    const pgid = child.pid;
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => void (stderr += chunk.toString()));
    const killOnExit = (): void => void (pgid !== undefined && killGroup(pgid));
    const cleanup = (): void => {
      process.off("exit", killOnExit);
      options.signal?.removeEventListener("abort", killOnExit);
      if (options.pidFile !== undefined) rmSync(options.pidFile, { force: true });
    };
    if (pgid !== undefined) {
      process.on("exit", killOnExit);
      options.signal?.addEventListener("abort", killOnExit, { once: true });
      if (options.signal?.aborted) killOnExit();
      if (options.pidFile !== undefined) {
        mkdirSync(dirname(options.pidFile), { recursive: true });
        writeFileSync(options.pidFile, `${pgid}\n`);
      }
    }
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (exitCode, signal) => {
      cleanup();
      resolve({ exitCode, signal, stdout, stderr });
    });
  });
}
