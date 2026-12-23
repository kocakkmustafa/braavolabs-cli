import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { apiFetch, type FetchLike } from "../forge/client";
import type { Config } from "../forge/config";
import { EXIT } from "../forge/exit-codes";
import { t } from "../forge/locale";
import { MAX_DIFF_CELLS, type CoderEvent, type FileChange } from "./coder";
import { credentialScope } from "./credential-scope";
import { loadPriceOverrides } from "./pricing";
import { repairSession, type RepairWork } from "./repair";
import { platformBudget } from "./repair-budget";
import { nextWork, parsePull, pullReader, PullUnreadable, repairWork, type Cause, type LivePull, type RepairFetch } from "./repair-github";
import { abandonMerge, checkout, startMerge, unresolved, type Checkout, type OpenMerge } from "./repair-git";
import { CounterUnusable } from "./repair-ledger";
import { repairProvider } from "./repair-provider";
import { BudgetUnknownSpend, monthLimits, type CompanyBudget } from "./repair-spend";
import { repairStore } from "./repair-state";
import { repairUsage } from "./repair-usage";
import { FIRST_GAP_MS, nextGap, pullFeed, sleep } from "./repair-watch";

/**
 * `braavo repair` (KOD-04), OFF unless BRAAVO_PR_REPAIR=1: reads one pull
 * request, and with --watch follows it. For failed checks, review remarks or a
 * conflict with the base branch it offers one round in the user's own checkout.
 * A person says yes to the round and to every edit; nothing is committed or
 * pushed. Without a readable budget, or without a terminal, it only reports.
 * See docs/pr-repair.md.
 */
export const repairEnabled = (env: NodeJS.ProcessEnv = process.env) => env.BRAAVO_PR_REPAIR === "1";
export const REPAIR_USAGE = "usage: braavo repair [<owner/repo#n>] [--dir <path>] [--model PROVIDER/model] [--watch] [--max-rounds <1-10>] [--max-turns <1-100>] [--budget <usd>] [--company <id> | --no-company] [--agent <id>]";

const FLAGS = ["dir", "model", "watch", "max-rounds", "max-turns", "budget", "company", "no-company", "agent"];
const SWITCHES = ["watch", "no-company"];
const BUDGET_STOPS = ["budget_used", "budget_unreadable", "spend_unknown", "price_unknown", "spend_unrecorded"];
const WATCH_LIMIT_MS = 12 * 3_600_000;
const MAX_TOKENS = 16_000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface RepairArgs {
  pull: { repo: string; number: number } | null;
  dir: string;
  model?: string;
  watch: boolean;
  maxRounds: number;
  maxTurns: number;
  budgetMicroUsd: number | null;
  company?: string;
  noCompany: boolean;
  agent?: string;
}

/** Null = show the usage. A flag that is misspelled, repeated or without its value is refused, never dropped. */
export function repairArgs(argv: readonly string[], positionals: readonly string[], flags: Readonly<Record<string, string | boolean>>): RepairArgs | null {
  if (Object.entries(flags).some(([k, v]) => !FLAGS.includes(k) || argv.filter(a => a === `--${k}`).length !== 1 ||
    (SWITCHES.includes(k) ? v !== true : typeof v !== "string" || !v.trim()))) return null;
  const text = (k: string) => flags[k] as string | undefined;
  const whole = (k: string, fallback: number, max: number) => {
    const v = text(k);
    const n = v === undefined ? fallback : /^\d{1,3}$/.test(v) ? Number(v) : 0;
    return n >= 1 && n <= max ? n : null;
  };
  const pull = positionals.length ? parsePull(positionals[0]) : null;
  const maxRounds = whole("max-rounds", 3, 10), maxTurns = whole("max-turns", 60, 100);
  const budget = text("budget");
  if (positionals.length > 1 || (positionals.length && !pull) || !maxRounds || !maxTurns ||
    (budget !== undefined && !/^\d{1,6}(\.\d{1,2})?$/.test(budget)) || (flags.company && flags["no-company"]) || (flags.agent && flags["no-company"]) ||
    ["company", "agent"].some(k => flags[k] !== undefined && !ID.test(text(k)!))) return null;
  return { pull, dir: text("dir") ?? ".", model: text("model"), watch: flags.watch === true, maxRounds, maxTurns,
    budgetMicroUsd: budget === undefined ? null : Math.round(Number(budget) * 1e6), company: text("company"), noCompany: flags["no-company"] === true, agent: text("agent") };
}

export interface RepairDeps {
  configDir: string;
  config(): Config;
  saveConfig?(cfg: Config): void | Promise<void>;
  keys: { get(provider: string): string | undefined };
  target: { provider: string; model: string };
  githubToken(): Promise<string | undefined>;
  print(line: string): void;
  /** Streamed text of the agent. */
  write?(text: string): void;
  paint?(diff: string): string;
  /** One question to the person at the terminal; undefined without one. An aborted question answers "". */
  ask?(question: string, signal: AbortSignal): Promise<string>;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Test seams; the defaults are the network and the clock. */
  fetchImpl?: typeof fetch;
  sandbox?: Parameters<typeof repairSession>[0]["sandbox"];
  now?: () => number;
  sleep?: typeof sleep;
  pollMs?: number;
}

/** Signs a terminal does not show, or shows as something else, by their number: a person must see what they allow. */
const visible = (s: string) => s.replace(/(?![\n\t ])[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/gu,
  c => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** A person can only allow what the terminal shows whole. */
const showable = (change: FileChange) => visible(change.path) === change.path && !/[\n\t]/.test(change.path) &&
  (change.before === null ? 0 : change.before.split("\n").length) * change.after.split("\n").length <= MAX_DIFF_CELLS;

const yes = (answer: string) => /^(y|yes|e|evet)$/i.test(answer.trim());
const usd = (micro: number) => (micro / 1e6).toFixed(2);

function causeText(cause: Cause, pull: LivePull): string {
  if (cause === "checks") return t("{0}: {1} failed check(s) on {2}.", pull.pull, pull.failures.length, pull.head.slice(0, 12));
  if (cause === "review") return t("{0}: {1} review remark(s) on {2}.", pull.pull, pull.remarks.length, pull.head.slice(0, 12));
  return t("{0}: conflicts with its base branch {1}.", pull.pull, pull.baseRef);
}

/** Exit code. Throws only for a fault of this program. */
export async function repairCommand(args: RepairArgs, deps: RepairDeps): Promise<number> {
  try { return await follow(args, deps); }
  catch (error) {
    if (deps.signal.aborted) return EXIT.INTERRUPTED;
    throw error;
  }
}

async function follow(args: RepairArgs, deps: RepairDeps): Promise<number> {
  const { print, signal, env = process.env } = deps;
  const send = (deps.fetchImpl ?? fetch) as typeof fetch;
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  const credentials = credentialScope();
  /** Names and texts from outside must not steer the terminal. */
  const clean = (s: string) => credentials.mask(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, "?");
  const say = (line: string) => print(clean(line));

  const here = await checkout(resolve(args.dir), signal);
  if (!here) { say(t("This folder is not a git checkout.")); return EXIT.USAGE; }
  const github = pullReader({ fetchImpl: send as unknown as RepairFetch, token: deps.githubToken });
  let target = args.pull;
  try {
    if (!target) {
      const repo = here.remotes.get("origin");
      const number = repo && here.branch ? await github.find(repo, here.branch, signal) : null;
      if (!repo || !number) { say(t("No single open pull request belongs to this branch. Name it: braavo repair owner/repo#12")); return EXIT.USAGE; }
      target = { repo, number };
    }
  } catch (error) {
    if (signal.aborted) return EXIT.INTERRUPTED;
    say(t("The pull request could not be read from GitHub. {0}", error instanceof PullUnreadable ? error.message : ""));
    return EXIT.GENERAL;
  }
  const { repo, number } = target;
  const pull = `${repo}#${number}`;

  // Who pays. A paid model needs a company's budget to be read, or a clear word that no company is involved.
  const cfg = deps.config();
  const companyId = args.noCompany ? null : args.company ?? cfg.defaultCompany ?? null;
  const priced = { keys: deps.keys, credentials, maxTokens: MAX_TOKENS, fetchImpl: send };
  const settings = { budgetMicroUsd: args.budgetMicroUsd, overrides: loadPriceOverrides(join(deps.configDir, "prices.json")) };
  const probe = repairProvider(deps.target, priced, settings);
  if (!probe.ok) { say(probe.message); return EXIT.USAGE; }
  const paid = probe.spend.route === "customer";
  if (paid && !companyId && !args.noCompany) { say(t("Choose whose budget counts: --company <id>, braavo use <id>, or --no-company.")); return EXIT.USAGE; }
  if (companyId && !ID.test(companyId)) { say(t("The company id is not valid.")); return EXIT.USAGE; }

  const folder = join(deps.configDir, "repair");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const checkpointDir = join(deps.configDir, "checkpoints");
  const attempts = repairStore(checkpointDir, here.root, pull);
  let usage: ReturnType<typeof repairUsage> = null;
  if (paid && companyId) {
    try { usage = repairUsage(folder, companyId, deps.config, { env, fetchImpl: send as unknown as FetchLike }); }
    catch { say(t("Spend cannot be recorded for the platform. No round starts.")); return EXIT.GENERAL; }
  }
  const provider = usage?.sink ? repairProvider(deps.target, { ...priced, usage: usage.sink }, settings) : probe;
  if (!provider.ok) { usage?.close(); say(provider.message); return EXIT.USAGE; }
  const readBudget = paid && companyId ? async (within: AbortSignal): Promise<CompanyBudget> => {
    // First tell the platform what was spent here, then read what everybody spent.
    await usage?.send(within);
    return platformBudget({ cfg: deps.config(), save: deps.saveConfig, fetchImpl: send as unknown as FetchLike, companyId, agentId: args.agent, own: usage?.own })(within);
  } : null;

  const feed = pullFeed<LivePull>(within => github.read(repo, number, within), signal, { pollMs: deps.pollMs, now });

  /** The monthly limits of the last reading; a round stopped by a budget is offered again only when they change. */
  let limits = "";
  let warned = false;
  /** Null: a round may be offered. Otherwise why not. */
  const blocked = async (snapshot: LivePull): Promise<string | null> => {
    const at = await checkout(here.root, signal);
    if (!at || at.head !== snapshot.head) return t("This checkout is not at the pull request's commit {0}. Update it to repair here.", snapshot.head.slice(0, 12));
    if (!at.clean) return t("This checkout has uncommitted changes. They are left alone; commit or move them to repair here.");
    if (readBudget) {
      let budget: CompanyBudget;
      try { budget = await readBudget(signal); }
      catch (error) {
        return error instanceof BudgetUnknownSpend ? t("A budget is set and some spend of this month has no known cost, so no round starts. An administrator can settle the cost of reported calls on the platform.")
          : t("The company budget could not be read, so no round starts.");
      }
      const months = monthLimits(budget);
      limits = JSON.stringify([budget.month, ...months.map(l => [l.key, l.limitMicroUsd])]);
      const refused = usage?.refused() ?? 0;
      if (refused && !warned && months.some(l => l.limitMicroUsd !== null)) {
        warned = true;
        say(t("{0} paid call(s) of this month were not accepted by the platform. This computer counts them in the budget, another one does not.", refused));
      }
      if (months.some(l => l.limitMicroUsd !== null && l.spentMicroUsd >= l.limitMicroUsd)) return t("The monthly budget is used up, so no round starts.");
    }
    return deps.ask ? null : t("Without a terminal this command only reports.");
  };

  const approveEdit = async (change: FileChange, within: AbortSignal): Promise<boolean> => {
    if (!showable(change)) { say(t("This change cannot be shown whole, so it is refused: {0}", change.path)); return false; }
    if (change.protected) say(t("Look closely, this file can run commands or steer tools: {0}", change.path));
    print(`\n${(deps.paint ?? (d => d))(visible(credentials.mask(change.diff)))}`);
    return yes(await deps.ask!(`${t("Apply this change? [y/N] ")}`, within));
  };
  const onEvent = (event: CoderEvent) => {
    if (event.type === "text") deps.write?.(clean(event.text));
    else if (event.type === "tool") say(`· ${event.name} ${event.summary}`);
  };

  const session = async (work: RepairWork, sessionId: string) => {
    try { return await openSession(work, sessionId)(); }
    // The counter is gone, was replaced or cannot be opened: no fault of this program, and nothing ran.
    catch (error) {
      if (!paid || !(error instanceof CounterUnusable)) throw error;
      return { reason: "spend_unrecorded", rounds: 0, retainedEdits: 0 };
    }
  };
  const openSession = (work: RepairWork, sessionId: string) => repairSession({ root: here.root, checkpointDir, sandbox: deps.sandbox, pull, work, sessionId,
    read: feed.read, subscribe: feed.subscribe, approve: approveEdit, onEvent, signal, maxRounds: args.maxRounds, maxTurns: args.maxTurns,
    spend: provider.spend, spendDir: folder, onCharge: usage?.charge, companyBudget: readBudget,
    approveRaise: async (raise, within) => yes(await deps.ask!(t("Raise the budget of this pull request from {0} to {1} USD? {2} USD are used. [y/N] ",
      usd(raise.fromMicroUsd), usd(raise.toMicroUsd), usd(raise.spentMicroUsd)), within)) });

  /** Runs one round and says how it ended. */
  const round = async (snapshot: LivePull, cause: Cause, key: string, before: number): Promise<{ reason: string; ran: boolean }> => {
    const nothing = { reason: "stopped", ran: false };
    let open: { at: Checkout; merge: OpenMerge } | undefined;
    const extra: Parameters<typeof repairWork>[3] = {};
    if (cause === "checks") extra.logs = await Promise.all(snapshot.failures.slice(0, 3).map(f => github.log(repo, f, signal)));
    if (cause === "conflict") {
      // Looked at again: the person may have worked here while the question was open.
      const at = await checkout(here.root, signal);
      if (!at?.clean || at.head !== snapshot.head) { say(t("This checkout changed. No round starts.")); return nothing; }
      const started = await startMerge(at, { repo, ref: snapshot.baseRef, sha: snapshot.baseSha }, signal);
      if (started.state !== "conflict") {
        say(started.state === "clean" ? t("The base branch merges here without a conflict. Merge it yourself and push.")
          : started.state === "in_the_way" ? t("Files that git ignores here would be overwritten by the merge. Move them away first: {0}", started.files.slice(0, 20).join(", "))
          : started.state === "open" ? t("This checkout was left as it is now. If git status shows an open merge, git merge --abort undoes it, together with every change made since.")
          : t("The base branch could not be merged here. Nothing was changed."));
        return nothing;
      }
      open = { at, merge: started.merge };
      extra.files = started.merge.files;
    }
    const sessionId = randomUUID();
    let result: Awaited<ReturnType<typeof session>> | undefined;
    try { result = await feed.during(() => session(repairWork(snapshot, cause, key, extra), sessionId)); }
    finally {
      if (open && !(result as { retainedEdits?: number } | undefined)?.retainedEdits) {
        const undone = await abandonMerge(open.at, open.merge).catch(() => false);
        say(undone ? t("The merge was undone; the checkout is as before.") : t("This checkout was left as it is now. If git status shows an open merge, git merge --abort undoes it, together with every change made since."));
      }
    }
    const kept = (result as { retainedEdits?: number }).retainedEdits ?? 0;
    deps.write?.("\n");
    say(reasonText(result.reason));
    if (kept) {
      say(t("{0} edit(s) kept, not verified. Check them, commit and push yourself. Undo: {1}", kept, `braavo code undo --session ${sessionId}`));
      const left = open ? unresolved(open.at.root, open.merge) : [];
      if (left.length) say(t("Still in conflict: {0}", left.join(", ")));
    }
    await usage?.send(signal);
    const ran = result.rounds > before;
    if (ran) await register(snapshot, cause, kept ? "edits_kept" : ["unverified", "turn_limit"].includes(result.reason) ? "no_edits" : "stopped");
    return { reason: result.reason, ran };
  };

  /** Tells the platform that a round ran, so a later merge can be tied to it (KOD-13). Its answer changes nothing here. */
  const register = async (snapshot: LivePull, cause: Cause, outcome: string) => {
    const current = deps.config();
    if (!companyId || !current.token) return;
    try {
      // Also after a Ctrl-C, for a short time: the round did run.
      await apiFetch(`/companies/${companyId}/repair-rounds`, { cfg: current, save: deps.saveConfig, method: "POST", raw: true, signal: AbortSignal.timeout(5_000), timeoutMs: 5_000,
        fetchImpl: send as unknown as FetchLike,
        body: { version: "repair-round.v1", roundId: randomUUID(), repository: repo, prNumber: number, headSha: snapshot.head, cause, outcome } });
    } catch { /* the platform may not keep them (404) or be away */ }
  };

  const end = now() + WATCH_LIMIT_MS;
  let gap = FIRST_GAP_MS;
  let seen = "";
  let told = "";
  const answered = new Set<string>();
  /** Work whose round a budget stopped before its first call, with the limits of that moment. */
  const parked = new Map<string, string>();
  try {
    if (args.watch) say(t("Watching {0}. Ctrl-C ends it.", pull));
    for (;;) {
      let snapshot: LivePull | undefined;
      try { snapshot = await feed.refresh(); }
      catch (error) {
        if (signal.aborted) break;
        const line = t("The pull request could not be read from GitHub. {0}", error instanceof PullUnreadable ? error.message : "");
        if (line !== told) say(told = line);
        if (!args.watch) return EXIT.GENERAL;
      }
      let changed = false;
      if (snapshot) {
        if (!snapshot.open) { say(t("{0} is closed. Nothing left to repair.", pull)); return EXIT.OK; }
        const work = nextWork(snapshot);
        const state = work?.key ?? `${snapshot.head}:${snapshot.checks}:${snapshot.merge}`;
        changed = state !== seen;
        seen = state;
        if (work && !answered.has(work.key)) {
          // Rounds and answers of earlier runs count: a restart never repeats a round.
          const store = attempts();
          if (!store) { say(t("Another repair is running on this computer.")); if (!args.watch) return EXIT.GENERAL; }
          else {
            let used: number, claimed: boolean;
            try { used = store.counts()?.attempts ?? 0; claimed = store.claimed(work.key); } finally { store.close(); }
            if (used >= args.maxRounds) { say(causeText(work.cause, snapshot)); say(reasonText("repair_limit")); return EXIT.OK; }
            if (claimed) { answered.add(work.key); say(causeText(work.cause, snapshot)); say(reasonText("duplicate")); }
            else {
              const why = await blocked(snapshot);
              const line = causeText(work.cause, snapshot) + (why ? ` ${why}` : "");
              if (line !== told) say(told = line);
              if (!why && parked.get(work.key) !== limits) {
                answered.add(work.key);
                if (yes(await deps.ask!(t("Start repair round {0} of {1} in {2}? [y/N] ", used + 1, args.maxRounds, clean(here.root)), signal))) {
                  // The question may have been open for long: act only on what is true now.
                  const latest = await feed.refresh().catch(() => undefined);
                  if (!latest || nextWork(latest)?.key !== work.key) { say(t("The pull request changed meanwhile.")); answered.delete(work.key); changed = true; }
                  else {
                    const { reason, ran } = await round(latest, work.cause, work.key, used);
                    if (["repair_limit", "turn_limit", "platform_spend_off", "sandbox_unavailable"].includes(reason)) return EXIT.OK;
                    if (BUDGET_STOPS.includes(reason)) {
                      // A counter that cannot be read or written does not mend itself.
                      if (!args.watch || reason === "spend_unrecorded") return EXIT.GENERAL;
                      // Nothing was called, so the work is still open; a reading that failed may work the next time.
                      if (!ran) { answered.delete(work.key); parked.set(work.key, ["budget_used", "price_unknown"].includes(reason) ? limits : "?"); }
                    }
                    changed = true;
                  }
                }
              }
            }
          }
        } else if (!work && changed) say(snapshot.checks === "pending" ? t("{0}: checks are still running.", pull) : t("{0}: nothing to repair.", pull));
      }
      if (signal.aborted || !args.watch) break;
      if (now() >= end) { say(t("The watch ended after {0} hours.", WATCH_LIMIT_MS / 3_600_000)); return EXIT.OK; }
      gap = snapshot ? nextGap(gap, changed) : nextGap(gap, false);
      await wait(gap, signal);
      if (signal.aborted) break;
    }
    return signal.aborted ? EXIT.INTERRUPTED : EXIT.OK;
  } finally { usage?.close(); }
}

function reasonText(reason: string): string {
  switch (reason) {
    case "unverified": return t("The round ended. Its result is not verified; the checks decide.");
    case "turn_limit": return t("The turn limit of this pull request is used up.");
    case "repair_limit": return t("The round limit of this pull request is used up.");
    case "duplicate": return t("This state already had its round.");
    case "budget_used": return t("Stopped: the next call does not fit the budget.");
    case "budget_unreadable": return t("Stopped: the company budget could not be read.");
    case "spend_unknown": return t("Stopped: a budget is set and some spend of this month has no known cost.");
    case "price_unknown": return t("Stopped: a budget is set and the price of a call is unknown.");
    case "spend_unrecorded": return t("Stopped: the spend could not be recorded on this computer.");
    case "provider_error": return t("Stopped: the model call failed.");
    case "sandbox_unavailable": return t("Stopped: this computer has no sandbox for the agent.");
    default: return t("Stopped: the round was refused or the pull request changed.");
  }
}
