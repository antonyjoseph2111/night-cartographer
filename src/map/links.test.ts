import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-helpers.js";
import { brokenLinks, declaredSlugs, githubSlug, isAboutLink, linksIn, targetsOn } from "./links.js";

const REPO = { slugs: ["antonyjoseph2111/actual", "actualbudget/actual"], branch: "master" };
const GITHUB = "https://github.com/actualbudget/actual";
const SHA = "45530638feaacf74c28fddb846ae91170a99d94e";
const INDEX = "packages/docs/docs/config/index.md";

function checkout(files: Record<string, string>): string {
  const root = tempDir();
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

/** The layout of actual's docs site. */
const SITE = {
  "packages/docs/docusaurus.config.js": "module.exports = {};",
  "packages/docs/docs/config/https.md": "# HTTPS",
  "packages/docs/docs/install/index.md": "# Install",
  "packages/docs/docs/install/docker.mdx": "# Docker",
  "packages/docs/static/img/a@2x.webp": "",
  "packages/docs/src/pages/download.md": "",
  "packages/sync-server/src/load-config.ts": "",
};

const broken = (lines: readonly string[], file = INDEX) => brokenLinks(checkout({ ...SITE, [file]: lines.join("\n") }), file, REPO).map((b) => b.link);

describe("brokenLinks", () => {
  it("reports actual's permalink to load-config.js, which is load-config.ts now", () => {
    const link = `${GITHUB}/blob/${SHA}/packages/sync-server/src/load-config.js#L43`;
    const root = checkout({ ...SITE, [INDEX]: `# Server\nCheck the schema at [/packages/sync-server/src/load-config.js](${link})` });
    expect(brokenLinks(root, INDEX, REPO)).toEqual([
      { file: INDEX, line: 2, link, path: "packages/sync-server/src/load-config.js", found: "packages/sync-server/src/load-config.ts" },
    ]);
  });

  it("follows docs-site links with and without an extension, anchors and folder indexes", () => {
    expect(
      broken([
        "[a](./https.md) [b](https) [c](../install/) [d](../install) [e](../install/docker#run) [f](../install/docker.mdx)",
        "![g](/img/a@2x.webp) [h](/install/index.md) [i](#anchor) [j](https://nginx.org/docs) [k](mailto:a@b.c)",
        "![l](../../static/img/a%402x.webp) [m](<./https.md> \"HTTPS\") [n]: ./https.md",
      ]),
    ).toEqual([]);
  });

  it("reports missing files by relative, root-relative, reference and HTML links", () => {
    expect(
      broken([
        "[a](./gone.md) [b](../install/gone) ![c](/img/gone.webp)",
        "[d]: ../gone.md",
        '<a href="./gone.json">e</a>',
        `see ${GITHUB}/blob/master/packages/gone.ts.`,
        `[f](https://github.com/antonyjoseph2111/actual/tree/master/packages/gone)`,
      ]),
    ).toEqual(["./gone.md", "../install/gone", "/img/gone.webp", "../gone.md", "./gone.json", `${GITHUB}/blob/master/packages/gone.ts`, "https://github.com/antonyjoseph2111/actual/tree/master/packages/gone"]);
  });

  it("does not report what it cannot decide", () => {
    expect(
      broken([
        // page routes, as actual's install docs link to /download
        "[a](../../../download) [b](/docs/gone) [c](/blog/release-1)",
        // pages of GitHub, other repositories, other branches and templates
        `[d](../../../../../../issues) [e](${GITHUB}/issues/524) [f](https://github.com/other/repo/blob/master/gone.ts)`,
        `[g](${GITHUB}/blob/release/v1/gone.ts) [h](${GITHUB}/blob/{branch}/gone.ts) [i](./%E0%A4%A.md)`,
        // code and comments are not links
        "`[j](./gone.md)` <!-- [k](./gone.md) -->",
        "<!--",
        "[l](./gone.md)",
        "-->",
        "```md",
        "[m](./gone.md)",
        "```",
      ]),
    ).toEqual([]);
  });

  it("leaves extensionless links of blog posts, pages and numbered folders alone", () => {
    expect(broken(["[a](../docs/install/pikapods)"], "packages/docs/src/pages/download.md")).toEqual([]);
    expect(broken(["[a](../../download) [b](./gone.md)"], "packages/docs/blog/post.md")).toEqual(["./gone.md"]);
    const root = checkout({ ...SITE, "packages/docs/docs/guide/01-start.md": "", [INDEX]: "[a](../guide/start)" });
    expect(brokenLinks(root, INDEX, REPO)).toEqual([]);
  });

  it("treats Markdown outside a docs site as plain files", () => {
    const root = checkout({
      ...SITE,
      "AGENTS.md": "[a](.github/rules.md) [b](/packages/docs) [c](LICENSE) [d](/docs/gone)",
      "packages/docs/README.md": "[a](gone)",
    });
    expect(brokenLinks(root, "AGENTS.md", REPO).map((b) => b.path)).toEqual([".github/rules.md", "LICENSE", "docs/gone"]);
    expect(brokenLinks(root, "packages/docs/README.md", REPO).map((b) => b.path)).toEqual(["packages/docs/gone"]);
    expect(brokenLinks(root, "missing.md", REPO)).toEqual([]);
  });
});

describe("link reading", () => {
  it("reads each target once, and survives unfinished links", () => {
    expect(targetsOn(`[a](${GITHUB}/blob/master/x_(1).md) <${GITHUB}> [^1]: note`)).toEqual([`${GITHUB}/blob/master/x_(1).md`, `${GITHUB}/blob/master/x_(1`, GITHUB]);
    expect(targetsOn("[a](never [b](<open")).toEqual(["never"]);
    expect(targetsOn("an odd ` backtick [a](b.md)")).toEqual(["b.md"]);
    expect(linksIn("x\n[a](b.md)")).toEqual([{ line: 2, target: "b.md" }]);
  });

  it("knows a path claim about a link on its line", () => {
    const root = checkout({ "a.md": "See [the schema](./load-config.js)\nand src/ghost.ts" });
    expect(isAboutLink(root, { subject: "packages/load-config.js", file: "a.md", line: 1 })).toBe(true);
    expect(isAboutLink(root, { subject: "src/ghost.ts", file: "a.md", line: 2 })).toBe(false);
    expect(isAboutLink(root, { subject: "x", file: "gone.md", line: 1 })).toBe(false);
  });

  it("reads the repository from configs and package.json", () => {
    expect(githubSlug("git@github.com:actualbudget/actual.git")).toBe("actualbudget/actual");
    expect(githubSlug("git+https://github.com/actualbudget/actual.git")).toBe("actualbudget/actual");
    expect(githubSlug("github:actualbudget/actual")).toBe("actualbudget/actual");
    expect(githubSlug("actualbudget/actual")).toBe("actualbudget/actual");
    expect(githubSlug("https://gitlab.com/a/b")).toBeUndefined();
    expect(githubSlug("/tmp/repo")).toBeUndefined();
    expect(declaredSlugs(checkout({ "package.json": '{"repository":"actualbudget/actual"}' }))).toEqual(["actualbudget/actual"]);
    expect(declaredSlugs(checkout({ "package.json": "{}" }))).toEqual([]);
    expect(declaredSlugs(tempDir())).toEqual([]);
  });
});
