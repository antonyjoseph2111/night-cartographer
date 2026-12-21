import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { trimLeadingSlashes, trimTrailingSlashes } from "../sonar/strings.js";
import { inside, otherExtensions } from "./claims.js";

export interface Link {
  readonly line: number;
  readonly target: string;
}

/** A link in a doc that points to no file. */
export interface BrokenLink {
  readonly file: string;
  readonly line: number;
  /** The link as written. */
  readonly link: string;
  /** The repository path it points to. */
  readonly path: string;
  /** Files there with the same name and another extension. */
  readonly found?: string;
}

/** Which links count as links into this repository. */
export interface LinkRepo {
  /** `owner/repo` of every GitHub repository this checkout is, e.g. the fork and its upstream. */
  readonly slugs: readonly string[];
  readonly branch: string;
}

const MAX_TARGET = 2000;
const URL_END = " \t)]>\"'<`|";
const TRAILING = ".,;:!?*";

/** The text without its inline code spans: a link written as code is not a link. */
function withoutCode(line: string): string {
  const parts = line.split("`");
  // an unmatched backtick is just a backtick: what follows it is not code
  const unmatched = parts.length % 2 === 0 ? `\`${parts.pop() as string}` : "";
  return parts.filter((_, i) => i % 2 === 0).join("") + unmatched;
}

/** The target that starts at `from`, just after `](`: up to the closing parenthesis or a title. */
function inlineTarget(line: string, from: number): string {
  if (line[from] === "<") {
    const close = line.indexOf(">", from);
    return close < 0 ? "" : line.slice(from + 1, close);
  }
  let depth = 0;
  const stop = Math.min(line.length, from + MAX_TARGET);
  for (let at = from; at < stop; at++) {
    const ch = line[at];
    if (ch === " " || (ch === ")" && depth === 0)) return line.slice(from, at);
    if (ch === "(") depth++;
    if (ch === ")") depth--;
  }
  return "";
}

/** `[id]: target`, but not a footnote. */
function referenceTarget(line: string): string | undefined {
  const text = line.trim();
  const at = text.indexOf("]");
  if (!text.startsWith("[") || text.startsWith("[^") || text[at + 1] !== ":") return undefined;
  const target = text.slice(at + 2).trim().split(" ")[0] ?? "";
  return target.startsWith("<") && target.endsWith(">") ? target.slice(1, -1) : target;
}

/** Each text that follows `marker`, up to the first of `ends`. */
function after(line: string, marker: string, ends: string, keep = false): string[] {
  const found: string[] = [];
  for (let at = line.indexOf(marker); at >= 0; at = line.indexOf(marker, at + marker.length)) {
    const from = keep ? at : at + marker.length;
    let end = from;
    while (end < line.length && !ends.includes(line[end] as string)) end++;
    found.push(line.slice(from, end));
  }
  return found;
}

function trimPunctuation(url: string): string {
  let end = url.length;
  while (end > 0 && TRAILING.includes(url[end - 1] as string)) end--;
  return url.slice(0, end);
}

/** The link targets on one line of Markdown, each once. */
export function targetsOn(line: string): string[] {
  const text = withoutCode(line);
  const inline: string[] = [];
  for (let at = text.indexOf("]("); at >= 0; at = text.indexOf("](", at + 2)) inline.push(inlineTarget(text, at + 2));
  const reference = referenceTarget(text);
  const bare = after(text, "https://github.com/", URL_END, true).map(trimPunctuation);
  const html = [...after(text, 'href="', '"'), ...after(text, 'src="', '"')];
  return [...new Set([...inline, ...(reference === undefined ? [] : [reference]), ...bare, ...html])].filter((t) => t !== "");
}

/** The line without `<!-- -->` comments, and whether one is still open at its end. */
function withoutComments(line: string, open: boolean): { text: string; open: boolean } {
  let text = "";
  let from = 0;
  let inComment = open;
  for (;;) {
    const at = line.indexOf(inComment ? "-->" : "<!--", from);
    if (at < 0) return { text: inComment ? text : text + line.slice(from), open: inComment };
    if (!inComment) text += line.slice(from, at);
    from = at + (inComment ? 3 : 4);
    inComment = !inComment;
  }
}

/** Every link of a Markdown text, leaving out code blocks and comments. */
export function linksIn(markdown: string): Link[] {
  const links: Link[] = [];
  let fence: string | undefined;
  let comment = false;
  for (const [index, raw] of markdown.split("\n").entries()) {
    const marker = raw.trimStart().slice(0, 3);
    if (fence !== undefined) {
      if (marker === fence) fence = undefined;
      continue;
    }
    if (!comment && (marker === "```" || marker === "~~~")) {
      fence = marker;
      continue;
    }
    const { text, open } = withoutComments(raw, comment);
    comment = open;
    links.push(...targetsOn(text).map((target) => ({ line: index + 1, target })));
  }
  return links;
}

const SITE_CONFIGS = ["docusaurus.config.js", "docusaurus.config.ts", "docusaurus.config.mjs", "docusaurus.config.cjs"];
const FILE_EXTENSIONS = new Set(
  "md mdx js jsx mjs cjs ts tsx json yml yaml toml txt sh png jpg jpeg gif svg webp pdf html css py rs go lock env".split(" ").map((e) => `.${e}`),
);
/** A link without a file extension may leave these out. */
const SUFFIXES = ["", ".md", ".mdx", "/index.md", "/index.mdx", "/README.md"];

/** The nearest directory above `file` that holds a docs site, or undefined. */
function siteDir(root: string, file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (SITE_CONFIGS.some((name) => inside(root, join(dir, name)) !== undefined)) return dir;
    if (dir === "." || dir === dirname(dir)) return undefined;
  }
}

/** True when the directory's file names carry ordering numbers, which a docs site drops from its URLs. */
function numbered(root: string, dir: string): boolean {
  const full = inside(root, dir);
  if (full === undefined || !statSync(full).isDirectory()) return false;
  return readdirSync(full).some((name) => {
    let digits = 0;
    while (digits < name.length && "0123456789".includes(name[digits] as string)) digits++;
    return digits > 0 && "-_.".includes(name[digits] ?? " ");
  });
}

const escapes = (path: string): boolean => path === ".." || path.startsWith(`..${sep}`);
const within = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}${sep}`);

/** The folders whose files a docs site turns into pages. */
const PAGE_DIRS = ["docs", "blog", "src/pages", "versioned_docs", "i18n"];

interface Target {
  /** The path the link names. */
  readonly path: string;
  /** Every place it may resolve to; the link is broken only when none exists. */
  readonly candidates: readonly string[];
}

function relativeTarget(root: string, file: string, link: string): Target | undefined {
  const rooted = link.startsWith("/");
  const extensionless = !FILE_EXTENSIONS.has(extname(trimTrailingSlashes(link)).toLowerCase());
  const above = siteDir(root, file);
  // a README beside the site's config is a plain file, not a page
  const site = above !== undefined && PAGE_DIRS.some((dir) => within(file, join(above, dir))) ? above : undefined;
  const name = trimLeadingSlashes(link);
  const path = rooted ? join(name) : join(dirname(file), link);
  // `../../issues` and the like lead to pages of the host, not to files
  if (escapes(path)) return undefined;
  // A docs site follows a link without an extension by URL. Only one from a doc to a doc is also a file path
  if (extensionless && site !== undefined) {
    const docs = join(site, "docs");
    if (rooted || !within(dirname(file), docs) || !within(path, docs)) return undefined;
  }
  const bases = [path];
  if (site !== undefined) {
    if (rooted) bases.push(...["", "static", "docs", "src/pages"].map((dir) => join(site, dir, name)));
    else {
      if (!link.startsWith(".")) bases.push(join(site, "docs", link), join(site, link));
      // a page's URL is one level below its folder, unless it is the folder's index
      if (extensionless) bases.push(join(dirname(file), basename(file, extname(file)), link));
      if (extensionless && numbered(root, dirname(path))) return undefined;
    }
  }
  const candidates = extensionless ? bases.flatMap((base) => SUFFIXES.map((suffix) => `${trimTrailingSlashes(base)}${suffix}`)) : bases;
  return { path, candidates };
}

const isCommit = (ref: string): boolean => ref.length >= 7 && ref.length <= 40 && [...ref.toLowerCase()].every((ch) => "0123456789abcdef".includes(ch));

const decode = (text: string): string | undefined => {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
};

/** A `blob`, `tree` or `raw` link into this repository; a commit's permalink must still exist today. */
function githubTarget(link: string, repo: LinkRepo): Target | undefined {
  const [owner, name = "", kind = "", ref = "", ...rest] = link.slice("https://github.com/".length).split("/");
  const slug = `${owner}/${name.endsWith(".git") ? name.slice(0, -4) : name}`.toLowerCase();
  if (!repo.slugs.some((s) => s.toLowerCase() === slug) || !["blob", "tree", "raw"].includes(kind)) return undefined;
  // another branch or a tag may hold other files, and a branch name may itself hold a slash
  if (![repo.branch, "main", "master", "HEAD"].includes(ref) && !isCommit(ref)) return undefined;
  const path = trimTrailingSlashes(decode(rest.join("/")) ?? "");
  return path === "" || escapes(join(path)) ? undefined : { path, candidates: [path] };
}

/** Where a link points in the checkout, or undefined when plain code cannot say. */
function targetOf(root: string, file: string, raw: string, repo: LinkRepo): Target | undefined {
  const bare = (raw.split("#")[0] ?? "").split("?")[0] ?? "";
  // templates and placeholders
  if (bare === "" || [..."{}<>$*"].some((ch) => bare.includes(ch))) return undefined;
  if (bare.startsWith("https://github.com/")) return githubTarget(bare, repo);
  // other sites and schemes (`mailto:`)
  if (bare.startsWith("//") || (bare.split("/")[0] ?? "").includes(":")) return undefined;
  const link = decode(bare);
  return link === undefined ? undefined : relativeTarget(root, file, link);
}

/**
 * The relative, root-relative and into-this-repository GitHub links of `file` that point to nothing.
 * Plain code only; whatever it cannot decide is not reported.
 */
export function brokenLinks(root: string, file: string, repo: LinkRepo): BrokenLink[] {
  const full = inside(root, file);
  if (full === undefined || !statSync(full).isFile()) return [];
  return linksIn(readFileSync(full, "utf8")).flatMap(({ line, target }): BrokenLink[] => {
    const to = targetOf(root, file, target, repo);
    if (to === undefined || to.candidates.some((candidate) => inside(root, candidate) !== undefined)) return [];
    const found = otherExtensions(root, to.path).join(", ");
    return [{ file, line, link: target, path: relative(root, join(root, to.path)), ...(found === "" ? {} : { found }) }];
  });
}

/** True when a path claim is about a link on the line it cites: `brokenLinks` decides those. */
export function isAboutLink(root: string, claim: { subject: string; file: string; line: number }): boolean {
  const full = inside(root, claim.file);
  if (full === undefined || !statSync(full).isFile()) return false;
  const line = readFileSync(full, "utf8").split("\n")[claim.line - 1] ?? "";
  const path = trimTrailingSlashes(claim.subject);
  const stem = basename(path, extname(path));
  return stem !== "" && targetsOn(line).some((target) => target.includes(stem));
}

/** `owner/repo` of a GitHub address as configs and package.json write it, or undefined. */
export function githubSlug(address: string): string | undefined {
  let rest = address.trim();
  const marker = ["github.com/", "github.com:", "github:"].find((m) => rest.includes(m));
  if (marker !== undefined) rest = rest.slice(rest.indexOf(marker) + marker.length);
  else if (rest.includes(":")) return undefined;
  const parts = trimTrailingSlashes(rest).split("/");
  const [owner, name = ""] = parts;
  const repo = name.endsWith(".git") ? name.slice(0, -4) : name;
  return parts.length === 2 && owner && repo ? `${owner}/${repo}` : undefined;
}

/** The repository the checkout's package.json names, which for a fork is the upstream. */
export function declaredSlugs(root: string): string[] {
  try {
    const { repository } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { repository?: unknown };
    const url = typeof repository === "string" ? repository : (repository as { url?: unknown } | undefined)?.url;
    const slug = typeof url === "string" ? githubSlug(url) : undefined;
    return slug === undefined ? [] : [slug];
  } catch {
    return [];
  }
}
