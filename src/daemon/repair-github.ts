import { createHash } from "node:crypto";
import { untrusted, UNTRUSTED_NOTE } from "./browse";
import { parseRepo } from "./github";
import type { PullSnapshot, RepairWork } from "./repair";
import { pullKey } from "./repair-state";

/**
 * What `braavo repair` reads from GitHub: one pull request, the checks and the
 * review remarks of its current head. GET requests only. Everything a stranger
 * could have written (check output, remarks, titles, file names) reaches a model
 * only through `untrusted`: it is data, never a command or a permission.
 */
export type RepairFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) =>
  Promise<{ status: number; headers: { get(name: string): string | null }; json(): Promise<unknown>; text(): Promise<string> }>;

export interface FailedCheck { id: number | null; name: string; conclusion: string; text: string; actions: boolean }
export interface Remark { id: string; author: string; text: string; path?: string; line?: number }
export interface LivePull extends PullSnapshot {
  repo: string;
  number: number;
  baseRef: string;
  baseSha: string;
  failures: FailedCheck[];
  remarks: Remark[];
}

const API = "https://api.github.com";
const PAGE = 100;
const MAX_PAGES = 10;
const MAX_LOG_CHARS = 8_000;
const MAX_ITEMS = 20;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

type Json = Record<string, any>;
const clip = (s: unknown, n: number) => (typeof s === "string" ? s : "").slice(0, n);

/** An answer this client cannot rely on; never read as "nothing to do". */
export class PullUnreadable extends Error {
  constructor(readonly status = 0) { super(status ? `GitHub answered ${status}` : "The answer from GitHub could not be read"); this.name = "PullUnreadable"; }
}

export function pullReader(options: { fetchImpl: RepairFetch; token(): Promise<string | undefined> }) {
  const request = async (path: string, signal: AbortSignal) => {
    const token = await options.token();
    return options.fetchImpl(`${API}${path}`, { method: "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "braavo-cli",
        ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  };
  const get = async (path: string, signal: AbortSignal): Promise<any> => {
    const res = await request(path, signal);
    if (res.status !== 200) throw new PullUnreadable(res.status);
    return res.json();
  };
  /** Every item, or an error: a cut list could hide a failed check or a remark. */
  const all = async (path: string, signal: AbortSignal, field?: string): Promise<Json[]> => {
    const items: Json[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`, signal);
      const part = field ? body?.[field] : body;
      if (!Array.isArray(part) || part.some(i => !i || typeof i !== "object")) throw new PullUnreadable();
      items.push(...part);
      if (field ? items.length >= body.total_count || !part.length : part.length < PAGE) {
        if (field && items.length < body.total_count) break;
        return items;
      }
    }
    throw new PullUnreadable();
  };

  return {
    async read(repo: string, number: number, signal: AbortSignal): Promise<LivePull> {
      const pull = pullKey(`${repo}#${number}`);
      const pr = await get(`/repos/${repo}/pulls/${number}`, signal) as Json;
      const head = pr?.head?.sha, baseSha = pr?.base?.sha, baseRef = pr?.base?.ref;
      if (pr?.number !== number || !["open", "closed"].includes(pr.state) || typeof head !== "string" || !SHA.test(head) ||
        typeof baseSha !== "string" || !SHA.test(baseSha) || typeof baseRef !== "string" || !baseRef) throw new PullUnreadable();
      const live: LivePull = { pull, repo, number, open: pr.state === "open", head, checkedHead: head, baseRef, baseSha, checks: "passed",
        review: "clear", merge: pr.mergeable === false ? "conflict" : pr.mergeable === true ? "clean" : "unknown", failures: [], remarks: [] };
      if (!live.open) return live;
      if (live.merge === "conflict") {
        // `base.sha` can be an older commit of the base branch; the conflict is with its tip.
        const tip = await get(`/repos/${repo}/git/ref/heads/${baseRef.split("/").map(encodeURIComponent).join("/")}`, signal) as Json;
        if (tip?.ref !== `refs/heads/${baseRef}` || tip.object?.type !== "commit" || typeof tip.object.sha !== "string" || !SHA.test(tip.object.sha)) throw new PullUnreadable();
        live.baseSha = tip.object.sha;
      }

      const runs = await all(`/repos/${repo}/commits/${head}/check-runs`, signal, "check_runs");
      const statuses = await all(`/repos/${repo}/commits/${head}/status`, signal, "statuses");
      for (const run of runs) {
        if (FAILED.has(run.conclusion)) live.failures.push({ id: Number.isSafeInteger(run.id) ? run.id : null, name: clip(run.name, 200), conclusion: run.conclusion,
          text: [run.output?.title, run.output?.summary, run.output?.text].map(s => clip(s, 4_000)).filter(Boolean).join("\n"),
          actions: run.app?.slug === "github-actions" });
      }
      for (const s of statuses) if (s.state === "failure" || s.state === "error")
        live.failures.push({ id: null, name: clip(s.context, 200), conclusion: s.state, text: clip(s.description, 1_000), actions: false });
      // A check that still runs may fail too: one round answers all of them, so it waits.
      const running = runs.some(r => r.status !== "completed") || statuses.some(s => s.state === "pending");
      live.checks = running ? "pending" : live.failures.length ? "failed" : "passed";

      const author = pr.user?.id;
      const counts = (item: Json) => item.user && item.user.id !== author && (TRUSTED.has(item.author_association) || item.user.type === "Bot");
      const reviews = (await all(`/repos/${repo}/pulls/${number}/reviews`, signal)).filter(r => r.commit_id === head && counts(r));
      const comments = (await all(`/repos/${repo}/pulls/${number}/comments`, signal)).filter(c => c.original_commit_id === head && !c.in_reply_to_id && counts(c));
      // Who approved this head after a remark no longer asks for it.
      const approved = new Map<number, number>();
      for (const r of reviews) if (r.state === "APPROVED") approved.set(r.user.id, Math.max(approved.get(r.user.id) ?? 0, Date.parse(r.submitted_at) || 0));
      const stands = (item: Json) => !((approved.get(item.user.id) ?? -1) >= (Date.parse(item.submitted_at ?? item.created_at) || 0)) && item.state !== "DISMISSED";
      for (const r of reviews) if (stands(r) && r.state !== "APPROVED" && r.state !== "PENDING" && clip(r.body, 1).length)
        live.remarks.push({ id: `r${r.id}`, author: clip(r.user.login, 60), text: clip(r.body, 6_000) });
      for (const c of comments) if (stands(c))
        live.remarks.push({ id: `c${c.id}`, author: clip(c.user.login, 60), text: clip(c.body, 6_000), path: clip(c.path, 500),
          ...(Number.isSafeInteger(c.original_line) ? { line: c.original_line } : {}) });
      if (live.remarks.length) live.review = "comment";
      return live;
    },

    /** The open pull request of a branch, or null when there is none or more than one. */
    async find(repo: string, branch: string, signal: AbortSignal): Promise<number | null> {
      const list = await get(`/repos/${repo}/pulls?${new URLSearchParams({ state: "open", head: `${repo.split("/")[0]}:${branch}` })}`, signal);
      return Array.isArray(list) && list.length === 1 && Number.isSafeInteger(list[0]?.number) ? list[0].number : null;
    },

    /** The end of a failed GitHub Actions job's log; empty when it cannot be read. */
    async log(repo: string, check: FailedCheck, signal: AbortSignal): Promise<string> {
      if (!check.actions || check.id === null) return "";
      try {
        const res = await request(`/repos/${repo}/actions/jobs/${check.id}/logs`, signal);
        if (res.status !== 200 || Number(res.headers.get("content-length") ?? 0) > 20_000_000) return "";
        return (await res.text()).slice(-MAX_LOG_CHARS);
      } catch { signal.throwIfAborted(); return ""; }
    },
  };
}

/** "owner/repo#12", a pull request address, or null. */
export function parsePull(value: string): { repo: string; number: number } | null {
  const m = /^(?:https:\/\/github\.com\/)?([^#\s]+?)(?:#|\/pull\/)([1-9]\d{0,9})\/?$/.exec(value.trim());
  const repo = m ? parseRepo(m[1]) : null;
  return repo ? { repo, number: Number(m![2]) } : null;
}

export type Cause = "conflict" | "checks" | "review";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const remarkKey = (pull: LivePull) => digest(JSON.stringify(pull.remarks.map(r => [r.id, r.text])));

/** The next thing a round could repair, or null. A conflict comes first: until it is solved GitHub may not run the checks. */
export function nextWork(pull: LivePull): { cause: Cause; key: string } | null {
  if (!pull.open) return null;
  if (pull.merge === "conflict") return { cause: "conflict", key: `conflict:${pull.head}:${pull.baseSha}` };
  if (pull.checks === "failed") return { cause: "checks", key: pull.head };
  if (pull.review === "comment") return { cause: "review", key: `review:${pull.head}:${remarkKey(pull)}` };
  return null;
}

/** The round's work for the agent. `extra` = job logs of the failed checks, or the files in conflict. */
export function repairWork(pull: LivePull, cause: Cause, key: string, extra: { logs?: string[]; files?: string[] } = {}): RepairWork {
  const source = `https://github.com/${pull.repo}/pull/${pull.number}`;
  const fence = (title: string, text: string) => untrusted({ url: source, title, text: text.slice(0, 30_000), truncated: text.length > 30_000 });
  const note = UNTRUSTED_NOTE.replace(/^Pages below were fetched from the web/, "The text below was fetched from GitHub");
  const more = (n: number) => (n > MAX_ITEMS ? `\n${n - MAX_ITEMS} more are not shown.` : "");
  const remarks = remarkKey(pull);
  if (cause === "checks") return { key,
    task: ["The checks of this pull request failed. Find the cause in this checkout and propose the smallest repair. Do not weaken or remove a test or a check to make it pass.", note,
      ...pull.failures.slice(0, MAX_ITEMS).map((f, i) => fence(`${f.name}: ${f.conclusion}`, [f.text, extra.logs?.[i]].filter(Boolean).join("\n\n") || "(no output)"))].join("\n\n") + more(pull.failures.length),
    current: s => s.head === pull.head && s.checks === "failed" };
  if (cause === "review") return { key,
    task: ["Reviewers left remarks on this pull request. Check each one against the code and propose the smallest change for those that are right. Say which ones you did not follow, and why.", note,
      ...pull.remarks.slice(0, MAX_ITEMS).map(r => fence(`${r.author}${r.path ? ` ${r.path}${r.line ? `:${r.line}` : ""}` : ""}`, r.text))].join("\n\n") + more(pull.remarks.length),
    current: s => s.head === pull.head && remarkKey(s as LivePull) === remarks };
  return { key,
    task: ["The base branch was merged into this checkout and some files conflict. Resolve every conflict marker (<<<<<<<, =======, >>>>>>>) so that the intent of both sides is kept. Change nothing else.", note,
      fence("files in conflict", (extra.files ?? []).join("\n"))].join("\n\n"),
    // The base branch may move on and GitHub may still be computing; only a solved conflict ends the work.
    current: s => s.head === pull.head && s.merge !== "clean" };
}
