import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-helpers.js";
import {
  SONAR_CLOUD_URL,
  describeSonarConfig,
  loadSonarConfig,
  parseSonarProperties,
  projectKeyForRepo,
  resolveProjectKey,
} from "./config.js";

describe("loadSonarConfig", () => {
  it("reads token and organization, defaulting to SonarQube Cloud", () => {
    expect(loadSonarConfig({ SONAR_TOKEN: " t ", SONAR_ORGANIZATION: "acme" })).toEqual({
      baseUrl: SONAR_CLOUD_URL,
      token: "t",
      organization: "acme",
    });
  });

  it("takes SONAR_HOST_URL without trailing slashes", () => {
    expect(loadSonarConfig({ SONAR_TOKEN: "t", SONAR_ORGANIZATION: "o", SONAR_HOST_URL: "https://sq.example.com//" }).baseUrl).toBe(
      "https://sq.example.com",
    );
  });

  it("trims a long run of trailing slashes fast (S8786)", () => {
    const host = `https://h${"/".repeat(200_000)}x${"/".repeat(200_000)}`;
    const started = performance.now();
    const { baseUrl } = loadSonarConfig({ SONAR_TOKEN: "t", SONAR_ORGANIZATION: "o", SONAR_HOST_URL: host });
    expect(performance.now() - started).toBeLessThan(200);
    expect(baseUrl).toBe(`https://h${"/".repeat(200_000)}x`);
  });

  it("names a missing variable but never prints the token", () => {
    expect(() => loadSonarConfig({ SONAR_ORGANIZATION: "o" })).toThrow("SONAR_TOKEN is not set");
    expect(() => loadSonarConfig({ SONAR_TOKEN: "s3cret", SONAR_ORGANIZATION: "  " })).toThrow(/^SONAR_ORGANIZATION is not set$/);
  });
});

describe("describeSonarConfig", () => {
  it("shows whether the token is set, not its value", () => {
    const text = describeSonarConfig({ baseUrl: SONAR_CLOUD_URL, token: "s3cret", organization: "acme" });
    expect(text).toBe("sonar https://sonarcloud.io org=acme token=set");
    expect(describeSonarConfig({ baseUrl: "u", token: "", organization: "o" })).toContain("token=missing");
  });
});

describe("parseSonarProperties", () => {
  it("parses key=value and key: value, skipping comments and blanks", () => {
    expect(parseSonarProperties("# c\n! c\n\nsonar.projectKey = acme_shop\r\nsonar.organization: acme\nsonar.empty=\nbroken line")).toEqual({
      "sonar.projectKey": "acme_shop",
      "sonar.organization": "acme",
      "sonar.empty": "",
    });
  });

  it("parses long adversarial lines fast (S8786)", () => {
    const n = 200_000;
    const text = [
      `k${" ".repeat(n)}x`,
      `${"a".repeat(n)}`,
      `long${"\t".repeat(n)}=${" ".repeat(n)}v${" ".repeat(n)}w`,
      `bad=${" ".repeat(n)}v\u2028w`,
    ].join("\n");
    const started = performance.now();
    const parsed = parseSonarProperties(text);
    expect(performance.now() - started).toBeLessThan(200);
    expect(parsed).toEqual({ long: `v${" ".repeat(n)}w` });
  });
});

describe("resolveProjectKey", () => {
  it("prefers SONAR_PROJECT_KEY", () => {
    expect(resolveProjectKey({ SONAR_PROJECT_KEY: "env_key" }, "sonar.projectKey=file_key")).toBe("env_key");
  });

  it("falls back to sonar.projectKey in the properties file", () => {
    expect(resolveProjectKey({}, "sonar.projectKey=file_key")).toBe("file_key");
  });

  it("treats template placeholders and absence as missing", () => {
    const message = "no Sonar project key: set SONAR_PROJECT_KEY or sonar.projectKey in sonar-project.properties";
    expect(() => resolveProjectKey({}, "sonar.projectKey=YOUR_PROJECT_KEY")).toThrow(message);
    expect(() => resolveProjectKey({ SONAR_PROJECT_KEY: " " }, undefined)).toThrow(message);
    expect(() => resolveProjectKey({}, "sonar.organization=x")).toThrow(message);
  });
});

describe("projectKeyForRepo", () => {
  it("reads the repo's sonar-project.properties", () => {
    const repo = tempDir();
    writeFileSync(join(repo, "sonar-project.properties"), "sonar.projectKey=acme_shop\n");
    expect(projectKeyForRepo(repo, {})).toBe("acme_shop");
  });

  it("uses only the env when the repo has no properties file", () => {
    expect(projectKeyForRepo(tempDir(), { SONAR_PROJECT_KEY: "k" })).toBe("k");
    expect(() => projectKeyForRepo(tempDir(), {})).toThrow("no Sonar project key");
  });
});
