import {
  CommandSubagentRunner,
  SubagentSupervisor,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand,
  type SubagentSessionStore,
} from "@future-agi/omega-core";
import { runInGroup, type GroupRun } from "./process-group.js";
import { TIRION_DEFAULTS } from "./result.js";

/** Backstop timeout when a caller does not specify `timeoutMs` (Tirion default + 60s grace). */
export const DEFAULT_TIRION_TIMEOUT_MS = (TIRION_DEFAULTS.timeoutSec + 60) * 1000;

/** One headless Tirion process. */
export interface TirionInvocation {
  readonly bin: string;
  readonly args: readonly string[];
  /** Where the running process group is recorded, so a restarted worker can kill it. */
  readonly pidFile: string;
  /** A one-line description of the work, recorded on the Omega subagent session. */
  readonly task: string;
  readonly cwd?: string;
  /** Extra environment on top of the filtered process environment. */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface TirionRun extends GroupRun {
  /** The Omega subagent session that ran it, when it went through a supervisor. */
  readonly omegaSessionId?: string;
}

export type TirionRunner = (invocation: TirionInvocation) => Promise<TirionRun>;

/**
 * Variables Tirion never needs: our own service tokens, webhook URLs, and orchestrator state paths
 * stay out of the model-driven process. Provider credentials used by Tirion itself (e.g. model keys)
 * are intentionally left alone so configured profiles keep working.
 */
export const WITHHELD_ENV = [
  "GITHUB_TOKEN",
  "GITHUB_API_URL",
  "SONAR_TOKEN",
  "SONAR_ORGANIZATION",
  "SONAR_PROJECT_KEY",
  "SONAR_HOST_URL",
  "DISCORD_WEBHOOK_URL",
  "OMEGA_HOME",
  "NIGHTSHIFT_GIT_BIN",
  "NIGHTSHIFT_TZ",
  "NIGHTSHIFT_RUN_HOURS",
] as const;

/** The environment a Tirion process gets: ours without the withheld tokens, plus `extra`. */
export function tirionEnv(base: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...extra };
  for (const name of WITHHELD_ENV) delete env[name];
  return env;
}

const unsupported = (what: string) => (): Promise<never> => Promise.reject(new Error(`the tirion process-group sandbox does not ${what}`));

/**
 * An Omega `Sandbox` that runs its one command through `runInGroup`: the process leads its own group,
 * its pid file lets a restarted worker kill it, and an abort or timeout kills the whole group.
 * `onExit` receives the raw exit (signal included), which the Omega result cannot carry.
 */
export function processGroupSandbox(pidFile: string, onExit: (run: GroupRun) => void): Sandbox {
  return {
    mode: "local",
    async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
      const timeout = new AbortController();
      const timer = command.timeoutMs ? setTimeout(() => timeout.abort(), command.timeoutMs) : undefined;
      const signal = command.signal === undefined ? timeout.signal : AbortSignal.any([command.signal, timeout.signal]);
      try {
        const run = await runInGroup({
          bin: command.command,
          args: command.args ?? [],
          pidFile,
          signal,
          env: tirionEnv(process.env, command.env),
          ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
        });
        onExit(run);
        return {
          exitCode: run.exitCode ?? 137,
          stdout: run.stdout,
          stderr: run.stderr,
          timedOut: timeout.signal.aborted,
          cancelled: command.signal?.aborted === true,
        };
      } finally {
        clearTimeout(timer);
      }
    },
    readFile: unsupported("read files"),
    writeFile: unsupported("write files"),
    listFiles: unsupported("list files"),
  };
}

export interface OmegaRunnerOptions {
  /** Recorded on every session, so a night's Tirion runs can be found together. Unique per process (Omega refuses a second live supervisor with the same id). */
  readonly supervisorId: string;
  readonly store?: SubagentSessionStore;
}

/**
 * Runs Tirion through Omega's `CommandSubagentRunner` under a `SubagentSupervisor`, so each run is an
 * Omega subagent session (with this supervisor id), while the process itself still runs in its own
 * group through {@link processGroupSandbox}.
 */
export function omegaTirionRunner(options: OmegaRunnerOptions): TirionRunner {
  const supervisor = new SubagentSupervisor({
    runner: new CommandSubagentRunner(),
    supervisorId: options.supervisorId,
    ...(options.store === undefined ? {} : { store: options.store }),
  });
  return async (invocation) => {
    let exit: GroupRun | undefined;
    const session = await supervisor.start({
      task: invocation.task,
      profile: {
        id: "tirion",
        name: "tirion",
        runtime: "code-agent",
        command: invocation.bin,
        args: [...invocation.args],
        timeoutMs: invocation.timeoutMs ?? DEFAULT_TIRION_TIMEOUT_MS,
      },
      sandbox: processGroupSandbox(invocation.pidFile, (run) => void (exit = run)),
      // stdin is ignored: the prompt goes in `--prompt @file`
      stdin: "",
      ...(invocation.cwd === undefined ? {} : { cwd: invocation.cwd }),
      ...(invocation.env === undefined ? {} : { env: { ...invocation.env } }),
      ...(invocation.signal === undefined ? {} : { signal: invocation.signal }),
      metadata: { pidFile: invocation.pidFile },
    });
    const finished = await supervisor.wait(session.id);
    if (exit === undefined) {
      throw new Error(`tirion did not start: ${finished.result?.stderr || finished.error || finished.status}`);
    }
    return { ...exit, omegaSessionId: finished.id };
  };
}

let defaultRunner: TirionRunner | undefined;

/** The process-wide runner: Omega sessions under supervisor `nightshift-<pid>`. */
export function defaultTirionRunner(): TirionRunner {
  defaultRunner ??= omegaTirionRunner({ supervisorId: `nightshift-${process.pid}` });
  return defaultRunner;
}
