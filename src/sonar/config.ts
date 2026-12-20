import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitPropertyLine, trimTrailingSlashes } from "./strings.js";

export const SONAR_CLOUD_URL = "https://sonarcloud.io";

/** What the client needs to reach SonarQube Cloud. Pass it around; never log it (use `describeSonarConfig`). */
export interface SonarConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly organization: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const required = (env: Env, name: string): string => {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** Reads SONAR_TOKEN, SONAR_ORGANIZATION and optional SONAR_HOST_URL. Errors name the variable, never its value. */
export function loadSonarConfig(env: Env): SonarConfig {
  const token = required(env, "SONAR_TOKEN");
  const organization = required(env, "SONAR_ORGANIZATION");
  const baseUrl = (env["SONAR_HOST_URL"]?.trim() || SONAR_CLOUD_URL);
  return { baseUrl: trimTrailingSlashes(baseUrl), token, organization };
}

/** A loggable view of the config: the token is reduced to whether it is set. */
export function describeSonarConfig(config: SonarConfig): string {
  return `sonar ${config.baseUrl} org=${config.organization} token=${config.token ? "set" : "missing"}`;
}

/** Parses Java-style `key=value` properties (comments, blank lines and `key: value` handled). */
export function parseSonarProperties(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
    const entry = splitPropertyLine(line);
    if (entry !== undefined) result[entry.key] = entry.value;
  }
  return result;
}

const isPlaceholder = (value: string): boolean => /^YOUR_/i.test(value);

/**
 * The project key for one repo: SONAR_PROJECT_KEY when set, else `sonar.projectKey` from the repo's
 * sonar-project.properties text. Template placeholders (`YOUR_...`) count as missing.
 */
export function resolveProjectKey(env: Env, propertiesText: string | undefined): string {
  const fromEnv = env["SONAR_PROJECT_KEY"]?.trim();
  if (fromEnv) return fromEnv;
  const fromFile = propertiesText === undefined ? undefined : parseSonarProperties(propertiesText)["sonar.projectKey"];
  if (fromFile && !isPlaceholder(fromFile)) return fromFile;
  throw new Error("no Sonar project key: set SONAR_PROJECT_KEY or sonar.projectKey in sonar-project.properties");
}

/** Thin I/O boundary: the project key of the repo checked out at `repoDir`. */
export function projectKeyForRepo(repoDir: string, env: Env = process.env): string {
  const file = join(repoDir, "sonar-project.properties");
  return resolveProjectKey(env, existsSync(file) ? readFileSync(file, "utf8") : undefined);
}
