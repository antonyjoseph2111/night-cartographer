import { claimDecisions, factText, wrongClaimText } from "../map/facts.js";
import { isMapJob, isSweepJob, parseFixJobId, type FixJob, type NightFacts } from "./facts.js";

/**
 * The morning report, written from `NightFacts` by plain templates: a night-shift handover that fits on
 * one screen, then the details below a divider. The only text not built here is the optional opening
 * line, which is labelled "(AI-written)".
 */

export interface RenderOptions {
  /** IANA time zone for every time shown, e.g. `UTC` or `Europe/London`. */
  readonly timeZone: string;
  /** Used only for the date of an empty night, which has no times of its own. */
  readonly now: number;
  /** One line from a model, shown labelled; the report is complete without it. */
  readonly opener?: string;
  /** Final SHA-256 chain hash of `run-log.jsonl`, shown under Run facts for verification. */
  readonly runLogHash?: string;
}

export interface MorningReport {
  readonly date: string;
  readonly main: string;
  readonly details: string;
  readonly markdown: string;
}

/** The main report never shows more than this many bullets, or more than this many items per list. */
export const MAX_BULLETS = 7;
export const MAX_LIST = 5;

const DAY_MS = 24 * 3_600_000;

export function formatClock(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
}

export function formatDay(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
}

export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Throws a RangeError naming the zone when Intl does not know it. */
export function checkTimeZone(timeZone: string): string {
  try {
    formatClock(0, timeZone);
  } catch {
    throw new RangeError(`unknown time zone "${timeZone}"`);
  }
  return timeZone;
}

/** The morning the report is for: the day after its night, else the day of its last line, else today. */
export function morningDate(facts: NightFacts, options: Pick<RenderOptions, "timeZone" | "now">): string {
  if (facts.night !== undefined) return new Date(Date.parse(`${facts.night}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  return formatDay(facts.end ?? options.now, options.timeZone);
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const issueName = (job: FixJob): string => `${job.rule ?? job.issueKey} in ${job.repo}`;

const prRef = (job: FixJob): string =>
  job.prNumber === undefined ? "no PR" : job.prUrl === undefined ? `PR #${job.prNumber}` : `[PR #${job.prNumber}](${job.prUrl})`;

const jobName = (facts: NightFacts, jobId: string): string => {
  const job = facts.fixJobs.find((j) => j.jobId === jobId);
  if (job !== undefined) return `the fix for ${issueName(job)}`;
  return jobId.startsWith("sonar-fix:") ? `the fix for ${parseFixJobId(jobId).issueKey}` : `job ${jobId}`;
};

const list = (items: readonly string[], max: number, more: (n: number) => string): string[] =>
  items.length <= max ? [...items] : [...items.slice(0, max), more(items.length - max)];

interface Timed {
  readonly at: number;
  readonly text: string;
}

function mood(facts: NightFacts): string {
  const tried = facts.fixJobs.filter((j) => j.tried).length;
  const fixed = facts.fixJobs.filter((j) => j.result === "passed").length;
  const failures = facts.fixJobs.filter(
    (j) => j.error !== undefined || j.result === "tests failing" || j.result === "change rejected" || j.result === "rejected by gate",
  ).length;
  if (facts.lines === 0) return "Quiet one.";
  if (tried === 0) return "A quiet night.";
  if (fixed === tried) return "A clean night.";
  if (fixed > 0 || failures === 0) return "A mixed night.";
  return "A rough night, honestly.";
}

function summaryBullet(facts: NightFacts): string {
  if (facts.lines === 0) return "Nothing ran: my log for this night is empty, so there's nothing to hand over.";
  const tried = facts.fixJobs.filter((j) => j.tried);
  const untried = facts.fixJobs.length - tried.length;
  const fixed = tried.filter((j) => j.result === "passed").length;
  const repos = new Set(tried.map((j) => j.repo)).size;
  const others = facts.otherJobs.filter((j) => !isSweepJob(j.jobId) && !isMapJob(j.jobId)).length;
  const parts =
    tried.length === 0
      ? ["Didn't try any SonarQube issues."]
      : [`Tried ${plural(tried.length, "SonarQube issue")} across ${plural(repos, "repo")}. ${fixed} fixed with a green gate.`];
  if (untried > 0) parts.push(`${plural(untried, "more fix job")} never got started.`);
  if (facts.claims.checked > 0) {
    parts.push(`Checked ${plural(facts.claims.checked, "claim")} (${facts.claims.verified} verified, ${facts.claims.unverified.length} unverified).`);
  }
  if (others > 0) parts.push(`Also ran ${plural(others, "other job")}.`);
  return parts.join(" ");
}

function shiftBullet(facts: NightFacts, tz: string): string | undefined {
  if (facts.start === undefined || facts.end === undefined) return undefined;
  const parts = [`On shift ${formatClock(facts.start, tz)}–${formatClock(facts.end, tz)} (${formatDuration(facts.end - facts.start)}).`];
  if (facts.budget !== undefined) parts.push(`Used ${facts.budget.used} of ${facts.budget.max} Tirion runs.`);
  if (facts.ending === "no sign-off") parts.push("My log stops there without a sign-off.");
  if (facts.ending === "error") parts.push("I stopped on an error.");
  return parts.join(" ");
}

function timeline(facts: NightFacts, tz: string): Timed[] {
  const t = (ms: number) => formatClock(ms, tz);
  const items: Timed[] = [];
  // A long night sweeps again and again; a repeat that found nothing new is only in the run facts.
  const swept = new Set<string>();
  for (const sweep of facts.sweeps) {
    const repeat = swept.has(sweep.repo);
    swept.add(sweep.repo);
    if (repeat && sweep.picked === 0) continue;
    const found = sweep.openIssues === undefined ? "" : `: ${plural(sweep.openIssues, "open issue")}`;
    const picked = sweep.picked === undefined ? "" : `, picked the top ${sweep.picked}`;
    items.push({ at: sweep.at, text: `${t(sweep.at)}: checked SonarQube for ${sweep.repo}${found}${picked}.` });
  }
  for (const job of facts.fixJobs) {
    const rejected = job.gates.find((g) => g.status === "ERROR");
    const passed = job.gates.filter((g) => g.status === "OK").at(-1);
    if (rejected !== undefined && passed !== undefined && job.result === "passed") {
      items.push({ at: rejected.at, text: `${t(rejected.at)}: SonarQube rejected my fix for ${issueName(job)}. I repaired it on round ${passed.round}.` });
    } else if (rejected !== undefined && job.gateStory !== undefined) {
      items.push({ at: rejected.at, text: `${t(rejected.at)}: ${issueName(job)}: ${job.gateStory}.` });
    }
  }
  for (const restart of facts.restarts) {
    const down = restart.downAt === undefined ? "" : `${t(restart.downAt)}: I was killed. `;
    const [first, ...rest] = restart.jobs;
    let up = `${t(restart.upAt)}: back up.`;
    if (first !== undefined) {
      const from = first.resumedStep === undefined ? "" : ` from step ${first.resumedStep.index} of ${first.resumedStep.count}`;
      const twice = first.repeated.length === 0 ? ", nothing done twice" : `; ${first.repeated.join(", ")} ran twice`;
      const others = rest.length === 0 ? "" : ` (plus ${plural(rest.length, "other job")})`;
      up = `${t(restart.upAt)}: picked up ${jobName(facts, first.jobId)} again${from}${twice}${others}.`;
    }
    items.push({ at: restart.downAt ?? restart.upAt, text: `${down}${up}` });
  }
  for (const wait of facts.limits) {
    const times = wait.times > 1 ? ` (${wait.times} times)` : "";
    const note = wait.note === undefined ? "" : `${wait.note}; `;
    const after =
      wait.resumedAt !== undefined
        ? `waited ${formatDuration(wait.resumedAt - wait.at)}, then carried on.`
        : wait.until === undefined
          ? "still waiting when the log ends."
          : `still waiting when the log ends (until ${t(wait.until)}).`;
    items.push({ at: wait.at, text: `${t(wait.at)}: hit the usage limit on ${wait.model ?? "my model"}${times} during ${jobName(facts, wait.jobId)}; ${note}${after}` });
  }
  for (const fallback of facts.fallbacks) {
    const after = fallback.limitedForMs === undefined ? "" : ` after ${formatDuration(fallback.limitedForMs)}`;
    items.push({ at: fallback.at, text: `${t(fallback.at)}: still limited${after}, so I switched ${jobName(facts, fallback.jobId)} to ${fallback.model}.` });
  }
  const budgetHolds = facts.holds.filter((h) => h.reason.includes("spend budget"));
  const firstBudget = budgetHolds[0];
  if (firstBudget !== undefined) {
    const waiting = new Set(budgetHolds.map((h) => h.jobId)).size;
    const max = facts.budget === undefined ? "" : ` of ${facts.budget.max} Tirion runs`;
    items.push({ at: firstBudget.at, text: `${t(firstBudget.at)}: used up tonight's budget${max}; ${plural(waiting, "fix job")} had to wait.` });
  }
  for (const hold of facts.holds.filter((h) => !h.reason.includes("spend budget"))) {
    items.push({ at: hold.at, text: `${t(hold.at)}: held ${jobName(facts, hold.jobId)}: ${hold.reason}.` });
  }
  return items.sort((a, b) => a.at - b.at);
}

function bullets(facts: NightFacts, events: readonly Timed[], tz: string): string[] {
  const fixed = [summaryBullet(facts), shiftBullet(facts, tz)].filter((b): b is string => b !== undefined);
  const room = MAX_BULLETS - fixed.length;
  if (events.length <= room) return [...fixed, ...events.map((e) => e.text)];
  const shown = events.slice(0, room - 1).map((e) => e.text);
  return [...fixed, ...shown, `…and ${plural(events.length - shown.length, "more thing")} in the timeline below.`];
}

function wrongItems(facts: NightFacts, tz: string): string[] {
  const t = (ms: number) => formatClock(ms, tz);
  const items: string[] = [];
  for (const job of facts.fixJobs) {
    const name = `**${issueName(job)}**${job.file === undefined ? "" : ` (${job.file})`}`;
    const rounds = job.rounds === undefined ? "" : ` after ${plural(job.rounds, "round")}`;
    if (job.result === "rejected by gate") {
      const failing = job.gates.at(-1)?.failing ?? [];
      const why = failing.length === 0 ? "" : ` (${failing.join("; ")})`;
      items.push(`${name}: SonarQube still rejected it${rounds}${why}. I closed ${prRef(job)} and kept the branch.`);
    } else if (job.result === "change rejected") {
      const why = list(job.rejection ?? ["no reason recorded"], 3, (n) => `and ${n} more`).join("; ");
      const pr = job.prNumber === undefined ? "I pushed nothing and opened no PR" : `I never pushed that change, closed ${prRef(job)} and kept the branch`;
      items.push(`${name}: I found no fix that keeps to the rules${rounds}: ${why}. ${pr}.`);
    } else if (job.result === "tests failing") {
      items.push(`${name}: the tests still failed${rounds}, so I never opened a PR.`);
    } else if (job.result === "gate timeout" || job.result === "gate never answered") {
      items.push(`${name}: SonarQube never gave a verdict on ${prRef(job)} in time. It's open, but unchecked.`);
    } else if (job.error !== undefined) {
      items.push(job.gateStory === undefined ? `${name}: failed outright: ${job.error}` : `${name}: ${job.gateStory}.`);
    } else if (job.tried && job.result === undefined && job.waiting === undefined && job.notFinished === undefined) {
      items.push(`${name}: started but never finished, and the log doesn't say why.`);
    }
  }
  for (const job of facts.otherJobs.filter((j) => j.outcome === "failed")) items.push(`**${job.jobId}** failed: ${job.error ?? "no reason recorded"}`);
  for (const wrong of facts.claims.wrong) items.push(wrongClaimText(wrong));
  for (const restart of facts.restarts) {
    for (const job of restart.jobs.filter((j) => j.repeated.length > 0)) {
      items.push(`After the restart at ${t(restart.upAt)}, ${job.repeated.join(", ")} of ${jobName(facts, job.jobId)} ran twice.`);
    }
  }
  if (facts.ending === "error" && facts.end !== undefined) items.push(`I stopped on an error at ${t(facts.end)}: ${facts.endError ?? "no message"}.`);
  if (facts.ending === "no sign-off" && facts.end !== undefined) {
    items.push(`My log stops at ${t(facts.end)} without a sign-off: I was probably killed and not restarted, so anything after that is missing.`);
  }
  if (facts.unreadable > 0) items.push(`${plural(facts.unreadable, "line")} of my log couldn't be read (probably cut off by a kill), so this report may miss something.`);
  return items;
}

function needsYou(facts: NightFacts): string[] {
  const refs = (jobs: readonly FixJob[]) => list(jobs.map((job) => prRef(job)), MAX_LIST, (n) => `and ${n} more in the table below`).join(", ");
  const items: string[] = [];
  const green = facts.fixJobs.filter((j) => j.result === "passed" && j.prNumber !== undefined);
  const unchecked = facts.fixJobs.filter((j) => (j.result === "gate timeout" || j.result === "gate never answered") && j.prNumber !== undefined);
  const closed = facts.fixJobs.filter((j) => (j.result === "rejected by gate" || j.result === "change rejected") && j.prNumber !== undefined);
  const notFinished = facts.fixJobs.filter((j) => j.notFinished !== undefined).length;
  const waiting = facts.fixJobs.filter((j) => j.waiting !== undefined && j.notFinished === undefined);
  const failed = facts.fixJobs.filter((j) => j.error !== undefined).length + facts.otherJobs.filter((j) => j.outcome === "failed").length;
  if (green.length > 0) items.push(`Review ${plural(green.length, "PR")} with a green gate (I never merge): ${refs(green)}.`);
  if (unchecked.length > 0) items.push(`Check ${refs(unchecked)} by hand: no gate verdict.`);
  if (closed.length > 0) items.push(`Decide on the closed ${refs(closed)}: finish it by hand, or delete the branch.`);
  if (waiting.length > 0) {
    const when = waiting.length === 1 ? "it runs" : "they run";
    items.push(`${plural(waiting.length, "fix job is", "fix jobs are")} still waiting in the queue; ${when} when the worker next starts.`);
  }
  if (notFinished > 0) items.push(`${plural(notFinished, "fix job")} not finished when the night ended (not failed); still in the queue for the next start.`);
  if (failed > 0) items.push(`Decide whether to re-queue the ${plural(failed, "failed job")}.`);
  if (facts.ending === "no sign-off") items.push("Check whether the worker is still running: it never signed off.");
  return items;
}

/** One line per fix, refuted doc claim or conflict left for a human: why, what could be done, and any closed PR. */
function decisionItems(facts: NightFacts): { items: string[]; footer: string[] } {
  const fixDecisions = facts.fixJobs.flatMap((job) => {
    if (job.decision === undefined) return [];
    const where = job.file === undefined ? "" : ` (${job.file})`;
    const options = job.decision.options.map((option, i) => `(${i + 1}) ${option}`).join(" ");
    const pr = job.prNumber === undefined ? "No PR." : `I closed ${prRef(job)}.`;
    return [`**${issueName(job)}**${where}: ${job.decision.reason} Options: ${options} ${pr}`];
  });
  const claims = claimDecisions(facts.claims);
  // said once under the list, not on every line
  return { items: [...fixDecisions, ...claims], footer: claims.length === 0 ? [] : ["", "I open no PR for these."] };
}

const cell = (value: string | number | undefined): string => {
  if (value === undefined) return "—";
  const flat = String(value).replaceAll("\n", " ");
  const short = flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
  return short.replaceAll("|", "\\|");
};

function details(facts: NightFacts, events: readonly Timed[], wrong: readonly string[], tz: string, runLogHash?: string): string {
  const t = (ms: number | undefined) => (ms === undefined ? "—" : `${formatDay(ms, tz)} ${formatClock(ms, tz)}`);
  const out: string[] = ["## Details", ""];
  out.push("### Fix jobs", "");
  if (facts.fixJobs.length === 0) out.push("None.");
  else {
    out.push("| Repo | Rule and message | Rounds | Gate | Result | PR |", "|---|---|---|---|---|---|");
    for (const job of facts.fixJobs) {
      const gate = job.gates.length === 0 ? undefined : job.gates.map((g) => g.status).join(" → ");
      const displayResult = job.result === "gate timeout" ? "gate never answered" : job.result;
      const result = displayResult ?? (job.notFinished !== undefined ? `not finished (${job.notFinished.reason})` : job.waiting !== undefined ? `waiting (${job.waiting.kind})` : job.error !== undefined ? "failed" : job.tried ? "unfinished" : "not started");
      const rule = job.message === undefined ? (job.rule ?? job.issueKey) : `${job.rule ?? job.issueKey}: ${job.message}`;
      out.push(`| ${cell(job.repo)} | ${cell(rule)} | ${cell(job.rounds)} | ${cell(gate)} | ${cell(result)} | ${job.prNumber === undefined ? "—" : prRef(job)} |`);
    }
    const stories = facts.fixJobs.filter((j) => j.gateStory !== undefined);
    if (stories.length > 0) {
      out.push("", "#### Gate rejections", "");
      for (const job of stories) out.push(`- **${issueName(job)}** (${prRef(job)}): ${job.gateStory}.`);
    }
  }
  if (facts.claims.checked > 0 || facts.claims.contradictions.length > 0 || facts.claims.brokenLinks.length > 0 || facts.claims.wrong.length > 0) {
    out.push("", "### Map and verification", "");
    out.push(
      `- Claims checked: ${facts.claims.checked} (${facts.claims.verified} verified, ${facts.claims.unverified.length} unverified)`,
      `- Contradictions: ${facts.claims.contradictions.length}`,
      `- Dead links in docs: ${facts.claims.brokenLinks.length}`,
      `- Earlier claims proved wrong: ${facts.claims.wrong.length}`,
    );
    for (const c of facts.claims.unverified) {
      out.push(`- Unverified \`${c.file}:${c.line}\` (${factText(c)}): ${c.reason}`);
    }
  }
  out.push("", "### Timeline", "");
  out.push(...(events.length === 0 ? ["Nothing unusual."] : events.map((e) => `- ${e.text}`)));
  const { items: decisions, footer } = decisionItems(facts);
  if (decisions.length > MAX_LIST) out.push("", "### Everything for you to decide", "", ...decisions.map((d) => `- ${d}`), ...footer);
  if (wrong.length > MAX_LIST) out.push("", "### Everything that went wrong", "", ...wrong.map((w) => `- ${w}`));
  out.push("", "### Run facts", "");
  const runs = facts.durableRuns.map((r) => `\`${r.runId}\` (${r.status})`).join(", ");
  const ended = { clean: "signed off cleanly", error: `stopped on an error: ${facts.endError ?? "no message"}`, "no sign-off": "no sign-off (log just stops)", unknown: "unknown (no worker events)" }[facts.ending];
  out.push(
    `- Night: ${facts.night ?? "unknown"} (times ${tz})`,
    `- Start: ${t(facts.start)}`,
    `- End: ${t(facts.end)}, ${ended}`,
    `- Duration: ${facts.start === undefined || facts.end === undefined ? "—" : formatDuration(facts.end - facts.start)}`,
    `- Tirion runs used: ${facts.budget === undefined ? "unknown" : `${facts.budget.used} of ${facts.budget.max}`}`,
    ...(facts.fallbackBudget === undefined ? [] : [`- Fallback runs used: ${facts.fallbackBudget.used} of ${facts.fallbackBudget.max}`]),
    `- Models: ${facts.models.length === 0 ? "none" : facts.models.join(", ")}`,
    `- Omega durable run: ${runs === "" ? "none recorded" : runs}`,
    `- Restarts recovered: ${facts.restarts.length}`,
  );
  for (const sweep of facts.sweeps) {
    out.push(`- SonarQube sweep of ${sweep.repo} at ${formatClock(sweep.at, tz)}: ${sweep.openIssues ?? "?"} open issues, picked ${sweep.picked ?? "?"}`);
  }
  out.push(`- Run log: ${plural(facts.lines, "line")} read, ${facts.unreadable} unreadable`);
  if (runLogHash !== undefined) out.push(`- Run log hash (SHA-256): \`${runLogHash}\``);
  if (facts.manifest !== undefined) {
    const parts = [`Node ${facts.manifest.nodeVersion}`];
    if (facts.manifest.omegaVersion !== null) parts.push(`omega-core ${facts.manifest.omegaVersion}`);
    if (facts.manifest.configHash !== null) parts.push(`config \`${facts.manifest.configHash.slice(0, 12)}\``);
    out.push(`- Run manifest: ${parts.join(", ")}`);
  }
  out.push("", "Every fact here comes from `run-log.jsonl` by plain code. Only a line marked (AI-written) comes from a model.");
  return out.join("\n");
}

export function renderReport(facts: NightFacts, options: RenderOptions): MorningReport {
  const tz = options.timeZone;
  const date = morningDate(facts, options);
  const events = timeline(facts, tz);
  const wrong = wrongItems(facts, tz);
  const tried = facts.fixJobs.some((j) => j.tried);
  const { items: decisions, footer } = decisionItems(facts);
  const allPassed = tried && decisions.length === 0 && wrong.length === 0;
  const wrongShown =
    wrong.length > 0
      ? list(wrong, MAX_LIST, (n) => `…and ${n} more under "Everything that went wrong" below.`)
      : [facts.lines === 0 ? "Nothing, because nothing ran." : allPassed ? "Nothing I know of: every fix I tried passed the gate and no job failed." : "Nothing I know of: no job failed."];
  const needs = needsYou(facts);
  const main = [
    `# Morning report, ${date}`,
    "",
    `_${mood(facts)} Times are ${tz}._`,
    ...(options.opener === undefined ? [] : ["", `> ${options.opener} _(AI-written)_`]),
    "",
    "Good morning. Here's what happened while you were asleep:",
    "",
    ...bullets(facts, events, tz).map((b) => `- ${b}`),
    "",
    "## What I got wrong",
    "",
    ...wrongShown.map((w) => `- ${w}`),
    "",
    ...(decisions.length === 0
      ? []
      : ["## For you to decide", "", ...list(decisions, MAX_LIST, (n) => `…and ${n} more under "Everything for you to decide" below.`).map((d) => `- ${d}`), ...footer, ""]),
    "## Needs you",
    "",
    ...(needs.length === 0 ? [decisions.length === 0 ? "- Nothing. The coffee's all yours." : "- Nothing besides the decisions above."] : needs.map((n) => `- ${n}`)),
    "",
    "— your night shift",
  ].join("\n");
  const detailText = details(facts, events, wrong, tz, options.runLogHash);
  return { date, main, details: detailText, markdown: `${main}\n\n---\n\n${detailText}\n` };
}
