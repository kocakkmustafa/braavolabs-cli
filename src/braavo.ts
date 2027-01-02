#!/usr/bin/env node
/**
 * braavo — Braavolabs CLI (Pillar 7, terminal-noir).
 *
 * The single terminal surface for Braavolabs. Two families of commands live
 * side by side:
 *   • council   — ask a question across several models (compare), run the
 *                 cheapest-capable-first cascade, inspect routing savings, manage
 *                 LOCAL BYOK keys, serverless local/direct modes, safe-spawn,
 *                 suggest-a-fix, and a dep-free MCP stdio client.
 *   • pipelines — list/trigger runs, steer a live run, hand a run across provider
 *                 boundaries, and inspect external connections.
 * Near-dep-free: Node 24.22.0+ global fetch + built-ins only, except `zod` —
 * pulled in solely by the opt-in `spawn --bridge` companion relay (see
 * forge/relay-protocol.ts) to validate the sealed relay contract; every
 * other command stays on built-ins alone. Token/defaults live in
 * ~/.braavo/config.json; a 401 transparently refreshes once and retries.
 *
 * ai morghulis · ai dohaeris.
 */
import { observationText } from "./forge/run-attribution";
import { t, getLocale, setLocale, localeArgs, numberText, moneyText, dateText, statusText, dayText } from "./forge/locale";
import { readEvidence, evidenceText } from "./server-evidence";
import { renderHelp } from "./forge/help";
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import { sessionUsage, sessionLines, hasSessionTotal, usageId, chatUsage } from "./forge/sessionUsage";
import { receiptJson, receiptLines, receiptState, sessionCoverageJson, sessionCoverageLines } from "./forge/receipt-coverage";
import { codexEmployeeUnavailable, codexOwnKey, forcedLoginArgs, overridesLoginMethod, signInLine, signInOption, spawnSurface, subscriptionGate } from "./core/subscription-policy";
import { CODEX_KEPT_KEY, CODEX_OWN_HOME, codexHomeEnv, codexHomeProblem, personCodexHomes, prepareCodexHome } from "./core/codex-home";
import { Config, isConfigOwnerCurrent, loadConfig, saveConfig, clearConfig, captureConfigOwner, commitLoginIfCurrent, otherTenant, classifyApiHost, CONFIG_DIR, CONFIG_PATH, UntrustedHostError } from "./forge/config";
import { approvalConflict, parseApprovalDecision } from "./forge/approvalDecision";
import { blockedText, goneText, isGone, openCard, SHOWN, stillOpen, waits } from "./forge/approval-open";
import { approvalAdviceText, parseApprovalAdvice } from "./forge/approvalAdvice";
import { cardText, findWaiting, jsonCardText, listText, listWaiting, noYes, outsideAsk, seen, shownRow, whyNotWaiting } from "./forge/outside-ask";
import { EXIT, type ExitCode } from "./forge/exit-codes";
import { emit, requireConfirmation, ConfirmationRequiredError } from "./forge/output";
import { workCopiesEnabled } from "./forge/work-copy-syntax";
import { phoneCodeEnabled } from "./forge/phone-code-syntax";
import { reasonWords, runReason, withListReasons } from "./forge/refusal";
import { pauseReason, pauseReasons } from "./forge/pause-reason";
import { lostReason, lostWords, outcomeOf, refusalWords, withOutcome, withRunOutcome } from "./forge/request-words";
import { CostOfferError, runCostConsentEnabled, obtainCostConsent, explainStartRefusal, parseRunBudget, type CostConsent } from "./forge/run-cost-consent";
import { runDoctor, humanDoctorCheck, checkLocalDatabase } from "./forge/doctor";
import { verifyEvidenceChain, humanChainReason } from "./forge/audit";
import { memoryAskOn, RUN_MEMORY_SYNTAX } from "./forge/memory-consent";
import { makeUi, Ui } from "./forge/ui";
import { screenWidth, wrapWords } from "./forge/terminal-text";
import { detectTheme, sanitize, sanitizeText } from "./forge/tui/theme";
import {
  ApiError,
  SessionChangedError,
  apiFetch,
  invalidateSession,
  login,
  logout,
  startCompare,
  pollCompare,
  pollRun,
  serverError,
  cancelCompare,
  cascade,
  savings,
  mediaPreview,
  mediaGenerate,
  mediaCatalog,
  mediaKeyPut,
  mediaKeyDelete,
  SessionEndedError, onSessionEnded,
} from "./forge/client";
import { SignInStoppedError } from "./forge/second-step";
import {
  IMAGE_MODELS,
  TTS_PROVIDERS,
  parseSize,
  estimateUsd,
  renderMediaPreview,
  renderImageResult,
  decodeAudio,
} from "./forge/media";
import { callerGrantsCommand } from "./forge/caller-grants";
import { callerIdentityEnabled } from "./forge/caller-proof";
import { keyName, makeKeyStore } from "./forge/keys";
import {
  resolveOllamaHost,
  resolveOllamaModel,
  listOllamaModels,
  ollamaChat,
  OllamaUnreachableError,
  OllamaDiscoveryError,
} from "./forge/local";
import {
  DIRECT_PROVIDERS,
  DIRECT_DEFAULT_MODEL,
  DirectApiError,
  directChat,
  isDirectProvider,
} from "./forge/direct";
import {
  SPAWN_VENDORS,
  VENDOR_SPECS,
  findBinary,
  spawnVendor,
  spawnVendorBridged,
  makeChildRef,
  makeSpawnBridgeHandlers,
  probeVendor,
  isSpawnVendor,
  type SpawnVendor,
  type VendorStatus,
} from "./forge/spawn";
import {
  assertMonitorUrl,
  checkMonitor,
  everyText,
  isDue,
  makeMonitorStore,
  newMonitorId,
  notifyOf,
  parseEvery,
  parseNotify,
  summaryPrompt,
  type CheckOutcome,
  type MonitorDef,
} from "./forge/monitor";
import { askToEnd, daemonPaths, ensureToken, runningDaemon, writeState, clearState } from "./daemon/lifecycle";
import { collectRepoContext, prependRepoContext } from "./forge/repo";
import {
  SUGGESTION_NOTE,
  defaultRunCmd,
  runFix,
  type AskFn,
  type FixOutcome,
} from "./forge/fix";
import {
  loadMcpConfig,
  saveMcpConfig,
  addMcpServer,
  removeMcpServer,
  parseMcpAdd,
  listServerTools,
  callServerTool,
  defaultMcpSpawn,
  McpVariableError,
  McpTimeoutError,
  McpProtocolError,
  mcpEnvNames,
  MCP_PROTOCOL_VERSION,
  type McpConfig,
  type McpServerDef,
  type McpTool,
  type McpCallResult,
} from "./forge/mcp";

// ── arg parsing: braavo <cmd> [positionals...] [--flag value | --flag] ────────
export interface ParsedArgs {
  cmd: string | undefined;
  positionals: string[];
  // Bare boolean flags (`--quiet`) are stored as the boolean `true`; value
  // flags (`--cmd foo`) as the string. Keeping them distinct is what lets a
  // value that happens to be the literal string "true" (e.g. `--cmd true`,
  // running the `true` command) survive — see `flag()` / `has()`.
  flags: Record<string, string | boolean>;
}

/** `--input`: the run's input, as JSON or `@file` with JSON in it. Anything else starts nothing. */
export function runInput(value: string | boolean): unknown {
  try {
    if (typeof value !== "string") throw new Error();
    return JSON.parse(value.startsWith("@") ? readFileSync(value.slice(1), "utf8") : value);
  } catch { throw new Error(t("--input needs JSON, or @ and the name of a JSON file. Nothing was started.")); }
}

export function parseArgs(argv: string[]): ParsedArgs {
  const cmd = argv[0];
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true; // bare boolean flag
      }
    } else {
      positionals.push(a);
    }
  }
  return { cmd, positionals, flags };
}

/** Value of a value-flag (`--k v` → "v"), or undefined for a bare/absent flag.
 * A value that is literally "true" (`--cmd true`) is returned as-is — only a
 * BARE `--k` (stored as boolean true) reads back as undefined. */
const flag = (flags: Record<string, string | boolean>, key: string): string | undefined =>
  typeof flags[key] === "string" ? (flags[key] as string) : undefined;

/** True when a boolean flag is present, bare (`--list`) or as `--list true`. */
const has = (flags: Record<string, string | boolean>, key: string): boolean =>
  flags[key] === true || flags[key] === "true";

// ── formatting helpers (money / tokens) ──────────────────────────────────────
function usd(n: unknown): string { return moneyText(n); }
function tokens(n: unknown): string { return numberText(n); }

/** Extract a genuine savings figure from compare findings, or null. Never fabricated. */
export function extractSaved(findings: any): { usd: number; tokens?: number } | null {
  const mm = findings?.multiModel ?? findings;
  const su = mm?.savedUsd ?? findings?.savedUsd;
  const st = mm?.savedTokens ?? findings?.savedTokens;
  if (typeof su === "number" && Number.isFinite(su)) {
    return { usd: su, tokens: typeof st === "number" && Number.isFinite(st) ? st : undefined };
  }
  return null;
}

// ── renderers (pure: ui in, string[] out — unit-tested) ───────────────────────
const indent = (text: string): string => text.replace(/^/gm, "  ");
export function renderCompareLines(ui: Ui, session: any): string[] {
  const out: string[] = [];
  const findings = session?.findings ?? {};
  const mm = findings.multiModel ?? {};

  // per-model answers may arrive as a record {model: answer|obj} or an array.
  const perModel = mm.perModel ?? {};
  const entries: Array<[string, any]> = Array.isArray(perModel)
    ? perModel.map((e: any, i: number) => [String(e?.model ?? e?.provider ?? `model ${i + 1}`), e])
    : Object.entries(perModel);

  for (const [model, val] of entries) {
    const answer = typeof val === "string" ? val : (val?.answer ?? val?.text ?? "");
    out.push(ui.primary(`── ${model} ──`));
    if (answer) out.push(String(answer));
    out.push("");
  }

  // A model that was asked and gave no answer is named, with the reason.
  for (const row of Array.isArray(mm.failed) ? mm.failed : []) {
    const name = [row?.provider, row?.model].filter(Boolean).join("/") || "?";
    out.push(t("{0} gave no answer:", sanitize(name)), indent(reasonWords(row?.error, row?.errorReason)), "");
  }
  if (mm.synthesizerError || mm.synthesizerErrorReason) {
    out.push(t("The answers could not be brought together:"), indent(reasonWords(mm.synthesizerError, mm.synthesizerErrorReason)), "");
  }

  const synthesis = mm.finalAnswer ?? mm.consensus ?? findings.summary;
  if (synthesis) {
    out.push(ui.primary(`── ${t("synthesis")} ──`));
    out.push(String(synthesis));
  }

  const saved = extractSaved(findings);
  if (saved) {
    out.push(ui.ember(t("≈ saved {0} · tokens: {1}", usd(saved.usd), tokens(saved.tokens))));
  }
  return out;
}

/** Why a cascade asked no further model. Every refusal of a spend rule and a check that failed end it as "budget-cap", so its sentence names no limit. */
const CASCADE_STOPS = new Map<unknown, string>([
  ["confident", "the answer was sure enough"],
  ["budget-cap", "the spending check allowed no further model"],
  ["frontier-reached", "there was no stronger model left"],
  ["max-attempts", "the number of tries was used up"],
]);

export function renderCascadeLines(ui: Ui, res: any): string[] {
  const out: string[] = [];
  out.push(String(res?.answer ?? ""));
  out.push("");
  const conf = typeof res?.confidence === "number" ? numberText(res.confidence, { style: "percent", maximumFractionDigits: 0 }) : "?";
  const esc = t(res?.escalated ? "escalated" : "no escalation");
  out.push(
    ui.steel(
      `${res?.provider ?? "?"}/${res?.model ?? "?"} · ${t("tier")}=${res?.tier ?? "?"} · ${t("confidence")}=${conf} · ${esc} · ${usd(res?.totalCostUsd)}`,
    ),
  );
  out.push(ui.dim(chatUsage(getLocale())));
  const attempts: any[] = Array.isArray(res?.attempts) ? res.attempts : [];
  if (attempts.length > 1) {
    for (const a of attempts) {
      out.push(ui.dim(`  ↳ ${a?.provider}/${a?.model} ${t("tier")}=${a?.tier} ${t("confidence")}=${numberText(a?.confidence, { style: "percent", maximumFractionDigits: 0 })} ${usd(a?.costUsd)}`));
    }
  }
  if (res?.stoppedReason) {
    const why = CASCADE_STOPS.get(res.stoppedReason);
    out.push(ui.dim(`  ${t("stopped: {0}", why ? t(why) : sanitize(res.stoppedReason))}`));
  }
  return out;
}

/** The answer an earlier model gave before a Stop ended the cascade or a further model failed, marked as what it is; the refusal itself follows below. Nothing without one. */
export function renderStoppedAnswer(ui: Ui, error: unknown): string[] {
  const kept = (error instanceof ApiError ? error.stoppedAnswer : null) as { text?: unknown; provider?: unknown; model?: unknown; failed?: unknown } | null | undefined;
  if (typeof kept?.text !== "string" || !kept.text.trim()) return [];
  const from = [kept.provider, kept.model].filter(v => typeof v === "string" && v).map(sanitize).join("/");
  return [ui.steel(from ? `${t("Answer of an earlier model")} · ${from}` : t("Answer of an earlier model")),
    kept.failed === true ? t("A further model failed to answer. This is only the answer of a model that was asked earlier. It can be incomplete or wrong, and it may have cost money.")
      : t("The work was stopped before a further model had answered. This is only the answer of a model that was asked earlier. It can be incomplete or wrong, and it may have cost money."),
    "", sanitizeText(kept.text), ""];
}

export function renderSavingsTable(ui: Ui, data: any): string[] {
  const r = data?.report ?? {};
  const b = r.breakdown ?? {};
  const days = data?.period?.days ?? "?";
  const pct = typeof r.savedPct === "number" ? ` (${numberText(r.savedPct / 100, { style: "percent", maximumFractionDigits: 0 })})` : "";
  const row = (label: string, value: string, accent = false): string =>
    `${ui.steel(label.padEnd(16))}${accent ? ui.primary(value) : value}`;

  const out: string[] = [];
  out.push(row(t("period"), dayText(days)));
  out.push(row(t("actual"), usd(r.actualUsd)));
  out.push(row(t("baseline"), usd(r.baselineUsd)));
  out.push(row(t("saved"), `${usd(r.savedUsd)}${pct}`, true));
  out.push(row(t("saved tokens"), tokens(r.savedTokens)));
  out.push(ui.primary(`── ${t("breakdown")} ──`));
  out.push(row(t("cheap routing"), usd(b.cheapRoutingUsd)));
  out.push(row(t("cache"), usd(b.cacheUsd)));
  out.push(row(t("retrieval"), usd(b.retrievalUsd)));
  if (data?.note) out.push(ui.dim(String(data.note)));
  return out;
}

export function renderModelsTable(
  ui: Ui,
  data: { ollamaHost: string; ollamaReachable: boolean; ollamaError?: string; ollamaModels: string[]; tools?: Map<string, import("./forge/model-fit").ToolSupport>; toolCalls?: Map<string, "passed" | "failed">; keyProviders: string[] },
): string[] {
  const out: string[] = [];
  out.push(ui.primary(`── ${t("local (Ollama)")} ──`));
  out.push(ui.steel(`  ${t("host: {0}", data.ollamaHost)}`));
  if (data.ollamaError) {
    out.push(ui.dim(`  ${data.ollamaError}`));
  } else if (!data.ollamaReachable) {
    out.push(ui.dim(`  ${t("not reachable — is it running?")}`));
  } else if (!data.ollamaModels.length) {
    out.push(ui.dim(`  ${t("no models installed — run: ollama pull <model>")}`));
  } else {
    if (data.tools) {
      out.push(ui.steel(t("Model · Tool calling (metadata only, unverified)")));
      const labels = { declared: t("Declared"), "not-declared": t("Not declared"), unknown: t("Unknown support") };
      const results = { passed: t("Passed our tool-call test"), failed: t("Failed our tool-call test") };
      for (const [name, support] of data.tools) {
        const run = data.toolCalls?.get(name);
        out.push(`  ${ui.primary(name)} | ${labels[support]}${run ? ` | ${results[run]}` : ""}`);
      }
    } else for (const m of data.ollamaModels) out.push(`  ${ui.primary(m)}`);
  }
  out.push("");
  out.push(ui.primary(`── ${t("direct (BYOK)")} ──`));
  for (const provider of DIRECT_PROVIDERS) {
    const has = data.keyProviders.includes(provider);
    const label = has ? ui.primary(t("key stored")) : ui.dim(t("no key — braavo keys add {0}", provider));
    out.push(`  ${provider.padEnd(10)} ${label}`);
  }
  return out;
}

// ── spawn (Lane-B) renderers ──────────────────────────────────────────────────
/** One-line, steel ToS-risk note shown before a spawn (suppressible via --quiet). */
export function spawnRiskLine(ui: Ui, vendor: SpawnVendor): string {
  return ui.steel(`· ${t("Official CLI; your account and the provider terms apply.")}`);
}

/** Honest "not installed" message + the graceful API-key fallback (rule g). */
export function spawnFallbackLines(ui: Ui, vendor: SpawnVendor, bridged = false): string[] {
  // EK4-03: only offer "log in with the official binary" where the MAL-10 table permits a subscription.
  const head = signInOption(vendor, bridged).subscription
    ? ui.fail(t("{0} CLI not found. Log in with the official {1} binary first, or use API-key mode:", vendor, vendor))
    : ui.fail(t("{0} CLI not found. Subscription sign-in is not available for it here; use your own API key or a local model (braavo local). API-key mode:", vendor));
  return [head, `  ${ui.primary(VENDOR_SPECS[vendor].fallback)}`];
}

/** `spawn --list`: installed-or-not + version, per vendor. Never probes login state. */
export function renderSpawnList(ui: Ui, statuses: VendorStatus[]): string[] {
  const out: string[] = [];
  out.push(ui.primary(`── ${t("spawn vendors (official CLIs)")} ──`));
  for (const s of statuses) {
    const state = s.installed
      ? ui.primary(t("installed{0}", s.version ? ` · ${s.version}` : ""))
      : ui.dim(t("not installed"));
    out.push(`  ${s.vendor.padEnd(8)} ${state}`);
    out.push(`  ${" ".repeat(8)} ${ui.steel(t("Official CLI; your account and the provider terms apply."))}`);
    // EK4-03: the sign-in route offered here is exactly what the MAL-10 provider table permits.
    out.push(`  ${" ".repeat(8)} ${ui.dim(signInLine(s.vendor))}`);
  }
  return out;
}

// ── fix (P-C4) renderers ──────────────────────────────────────────────────────
/** Suggestion-only output; green short-circuit prints an arc line and no model text. */
export function renderFixLines(ui: Ui, outcome: FixOutcome): string[] {
  if (outcome.green) {
    return [ui.primary(t("✓ tests already green"))];
  }
  return [
    ui.steel(`· ${t(SUGGESTION_NOTE)}`),
    ui.dim(`  ${t("(exit {0} — braavo never applies changes)", outcome.code)}`),
    "",
    String(outcome.suggestion ?? ""),
  ];
}

// ── mcp (P-C4) renderers ──────────────────────────────────────────────────────
const mcpEnvHint = () => t("This MCP server gets only the basic variables of your terminal. If it needs another one, name it: braavo mcp add <name> --env <VARIABLE> -- <command>");

function mcpFailure(error: unknown, call: boolean, name: string, def: McpServerDef): string {
  if (error instanceof RangeError && error.message === t("timeoutMs must be a finite positive number no greater than 2147483647")) return error.message;
  if (error instanceof McpProtocolError) return t("MCP needs attention. Check that the server supports stdio and protocol {0}.", MCP_PROTOCOL_VERSION) +
    (mcpEnvNames(def).length ? "" : " " + mcpEnvHint());
  if (error instanceof McpVariableError) return error.variable ? error.message : `${name}: ${error.message}`;
  const message = (error instanceof McpTimeoutError
    ? t("MCP needs attention. The server timed out. Check the server and timeout setting.")
    : t("MCP needs attention. Check the server command and stdio protocol, then reconnect with braavo mcp tools <name>.")) + " " + mcpEnvHint();
  return call ? message + " " + t("Check the outcome before repeating the call. The CLI did not retry it.") : message;
}

export function renderMcpList(ui: Ui, cfg: McpConfig): string[] {
  const names = Object.keys(cfg).sort();
  if (!names.length) {
    return [ui.dim(t("No MCP servers. Add one: braavo mcp add <name> -- <command> [args...]"))];
  }
  const out = [ui.primary(`── ${t("mcp servers")} ──`)];
  for (const name of names) {
    const def = cfg[name];
    out.push(`  ${ui.primary(name.padEnd(16))} ${ui.steel(`${def.command} ${def.args.join(" ")}`.trim())}${mcpEnvNames(def).map((variable) => ui.dim(`  --env ${variable}`)).join("")}`);
  }
  return out;
}

export function renderMcpTools(ui: Ui, server: string, tools: McpTool[]): string[] {
  const out = [ui.primary(`── ${t("{0} · tools ({1})", server, numberText(tools.length))} ──`)];
  if (!tools.length) {
    out.push(ui.dim(`  ${t("(server exposed no tools)")}`));
    return out;
  }
  const width = Math.min(28, Math.max(...tools.map((t) => t.name.length)));
  for (const t of tools) {
    const desc = (t.description ?? "").split("\n")[0];
    out.push(`  ${ui.primary(t.name.padEnd(width))}  ${ui.steel(desc)}`.trimEnd());
  }
  return out;
}

export function renderMcpCallResult(ui: Ui, result: McpCallResult): string[] {
  const texts = result.content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => String(c.text));
  const body = texts.length ? texts.join("\n") : t("(no textual content)");
  if (result.isError) {
    return [ui.fail(t("tool reported an error:")), body];
  }
  return [body];
}

/**
 * Resolve the optional --repo context block. `enabled` is presence of --repo.
 * Dies with an honest error when --repo is set but cwd is not a git repo, so we
 * never silently drop the context the user asked for.
 */
function resolveRepoBlock(enabled: boolean, die: (msg: string) => never, ui: Ui): string | undefined {
  if (!enabled) return undefined;
  const res = collectRepoContext({ cwd: process.cwd() });
  if (!res.ok) die(res.error);
  if (res.truncated) ui.warn(t("repo context exceeded 4KB — truncated"));
  return res.text;
}

// ── interactive helpers ───────────────────────────────────────────────────────
class CommandInterruptedError extends Error {}

/** Ctrl-C stops the local wait; remote mutations require their explicit command. */
async function interruptible<T>(message: () => string, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const interrupt = () => controller.abort(new CommandInterruptedError(message()));
  process.once("SIGINT", interrupt);
  try { return await action(controller.signal); }
  finally { process.removeListener("SIGINT", interrupt); }
}

/** SOH-06: whether this run may remember something. `started`: it was started just now, in the company the server named. */
async function memoryQuestion(cfg: Config, runId: string, started?: { companyId: unknown }): Promise<void> {
  const { askMemory, laterText, openAnswers, sentText } = await import("./forge/memory-ask");
  let shown = false, sending = false;
  await interruptible(() => sending ? sentText(runId) : shown ? laterText(runId) : t("Stopped waiting for the answer."), signal => askMemory({
    cfg, runId, signal, started: !!started, companyId: typeof started?.companyId === "string" ? started.companyId : undefined,
    sending: now => { sending = now; }, open: () => { shown = true; return openAnswers(signal); }, print: line => console.log(line), width: () => screenWidth(process.stdout),
  }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function prompt(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    }),
  );
}

/** Read a secret without echoing it to the terminal. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let primed = false;
    // Suppress echo of typed characters; still show the question once.
    (rl as any)._writeToOutput = (str: string) => {
      if (!primed) {
        process.stdout.write(str);
        primed = true;
      }
    };
    rl.question(question, (ans) => {
      rl.close();
      process.stdout.write("\n");
      resolve(ans.trim());
    });
  });
}

/** One line that may be asked again: Ctrl-C and a closed input both answer undefined. */
function promptCode(question: string): Promise<string | undefined> {
  return new Promise(resolve => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
    rl.once("close", () => resolve(undefined));
    rl.once("SIGINT", () => rl.close());
    rl.question(question, answer => { resolve(answer); rl.close(); });
  });
}

const HELP = (ui: Ui): string => renderHelp(ui);

async function reviewedRestore<T>(restore: (reply?: string) => T): Promise<T> {
  const { RestoreReview } = await import("./daemon/restore-review");
  try { return restore(); }
  catch (error) {
    if (!(error instanceof RestoreReview)) throw error;
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new ConfirmationRequiredError(t("Protected undo requires terminal confirmation."));
    for (const { path, before } of error.paths) {
      const preview = JSON.stringify({ path, action: before === null ? "delete" : "restore", bytes: Buffer.byteLength(before ?? "") });
      console.error(preview.replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, c =>
        "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
    }
    console.error("SHA-256 " + error.fingerprint);
    const yes = await new Promise<boolean>(resolve => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      rl.once("close", () => resolve(false));
      rl.once("SIGINT", () => rl.close());
      rl.question(t("Undo these protected changes? [y/N] "), answer => {
        resolve(/^(y|yes)$/i.test(answer.trim()));
        rl.close();
      });
    });
    if (!yes) throw new ConfirmationRequiredError(t("Protected undo declined."));
    return restore(error.fingerprint);
  }
}

/** EK1-06: signing in as somebody else ends what the earlier account gave to other tools, also while no daemon runs. */
async function endAccessOfOthers(cfg: Config, ui: ReturnType<typeof makeUi>): Promise<void> {
  try {
    const { endAllAccess } = await import("./daemon/gateway-store"); const { accountOf } = await import("./daemon/usage-outbox");
    endAllAccess(daemonPaths().dir, "signed-out", accountOf(cfg));
  } catch { console.error(ui.fail(t("The access of other tools could not be ended in its file. Run braavo logout again."))); }
}

async function main(): Promise<void> {
  const language = localeArgs(process.argv.slice(2));
  setLocale(language.locale);
  const ui = makeUi();
  const errorUi = makeUi({ tty: Boolean(process.stderr.isTTY) });
  // Function declarations (not const arrows) so control-flow analysis narrows
  // through the `never` guard sites below (e.g. `if (!x) die(...)`).
  function die(msg: string, code: ExitCode = EXIT.GENERAL): never {
    console.error(ui.fail(msg));
    process.exit(code);
  }
  function usage(msg: string): never {
    return die(msg.startsWith("usage: ") ? t("Usage: {0}", msg.slice(7)) : msg, EXIT.USAGE);
  }
  function requireAuth(cfg: Config): void {
    if (!cfg.token) die(t("Not logged in. Run: braavo login"), EXIT.AUTH);
  }

  // `braavo --no-tui` alone is the plain no-argument behaviour (help); anything else parses as before.
  const bareNoTui = language.argv.length === 1 && language.argv[0] === "--no-tui";
  const { cmd, positionals, flags } = parseArgs(bareNoTui ? [] : language.argv);
  const pairOwner = cmd === "daemon" && process.argv.slice(2).some(arg => /^--pair-owner(?:=|$)/.test(arg));
  if (pairOwner && (process.argv.slice(2).join("\0") !== "daemon\0run\0--relay\0--pair-owner" ||
      process.env.BRAAVO_PAIRING_OWNER !== "1" || !process.stdin.isTTY || !process.stdout.isTTY)) {
    usage("usage: BRAAVO_PAIRING_OWNER=1 braavo daemon run --relay --pair-owner (TTY)");
  }
  if (language.missing) usage(t("--lang requires a language code."));
  if (language.unsupported) console.error(ui.fail(t("Unsupported language {0}; using en.", language.unsupported)));
  if (Object.keys(flags).some(key => key.startsWith("reasoning-effort="))) usage(t("Use --reasoning-effort low|medium|high (separate flag and value)"));
  const effort = flag(flags, "reasoning-effort");
  if (flags["reasoning-effort"] !== undefined) {
    if (cmd !== "ask" || flags.models === undefined) usage(t("--reasoning-effort requires ask with --models PROVIDER/model,..."));
    if (effort !== "low" && effort !== "medium" && effort !== "high") usage(t("--reasoning-effort requires low, medium or high"));
  }
  if (cmd === "--version" || cmd === "-v") {
    console.log((require("../package.json") as { version: string }).version);
    return;
  }
  if (!cmd && language.argv.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
    // Interactive terminal, no arguments: the full-screen board. Pipes, scripts and --no-tui keep the help text below.
    const { launchBoard } = await import("./forge/tui/launch");
    await launchBoard({ loggedIn: Boolean(loadConfig().token) });
    return;
  }
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h" || (flags.help === true && (cmd !== "spawn" || positionals.length === 0) && (language.argv.indexOf("--") < 0 || language.argv.indexOf("--help") < language.argv.indexOf("--")))) {
    console.log(renderHelp(ui, flags.help === true ? cmd : undefined));
    return;
  }
  // KOD-04, OFF: without the flag the command does not exist.
  if (cmd === "repair" && process.env.BRAAVO_PR_REPAIR === "1") {
    process.exitCode = await (await import("./daemon/repair-cli")).repairCli(language.argv, positionals, flags, usage, die);
    return;
  }
  // EK1-06, OFF: without the flag the command does not exist.
  if (cmd === "local-access" && process.env.BRAAVO_LOCAL_ADDRESS === "1") {
    process.exitCode = await (await import("./forge/local-access")).localAccessCommand({ args: positionals, flags });
    return;
  }
  // EK2-04 b, OFF: without the flag the command does not exist.
  if (cmd === "executor" && process.env.BRAAVO_EXECUTOR === "1") {
    const cfg = loadConfig();
    requireAuth(cfg);
    const stop = new AbortController();
    process.once("SIGINT", () => stop.abort());
    const { executorCommand } = await import("./daemon/executor-command");
    const { daemonGrantAsk } = await import("./daemon/executor-ask");
    // Ctrl-C and a closed input both answer "": the enrollment then stays open for --code.
    const askCode = process.stdin.isTTY && process.stdout.isTTY ? (question: string) => new Promise<string>(resolve => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.once("close", () => resolve(""));
      rl.once("SIGINT", () => rl.close());
      rl.question(question, answer => { resolve(answer.trim()); rl.close(); });
    }) : undefined;
    process.exitCode = await executorCommand({ cfg, configDir: CONFIG_DIR, args: positionals, yes: flags.yes === true, code: flags.code, askCode,
      print: line => console.log(line), signal: stop.signal, ask: daemonGrantAsk() });
    return;
  }
  // ONY-15, OFF: without the flag the command does not exist.
  if (cmd === "relay-phones" && process.env.BRAAVO_SEALED_RELAY === "1") {
    const cfg = loadConfig();
    requireAuth(cfg);
    const { relayPhonesCommand } = await import("./forge/relay-sealed-setup");
    process.exitCode = await relayPhonesCommand(cfg, CONFIG_DIR, positionals, line => console.log(line));
    return;
  }
  if (cmd === "company" && language.argv[1] === "team-defaults") {
    const { teamDefaults } = await import("./team-defaults");
    const cfg = loadConfig();
    requireAuth(cfg);
    const result = await teamDefaults(cfg, language.argv.slice(2)).catch(() =>
      die("braavo company team-defaults <tenant> <company> show | <BALANCED|SUPERVISED|revoke> <revision> --confirm"));
    console.log(JSON.stringify(result));
    return;
  }
  if (cmd === "company" && language.argv[1] === "team-file") {
    const { transferTeamFile } = await import("./team-file");
    const cfg = loadConfig();
    requireAuth(cfg);
    const result = await transferTeamFile(cfg, language.argv.slice(2)).catch(() =>
      die(language.locale === "tr" ? "Aktarım doğrulanamadı. Yeniden denemeden önce dosyayı ve şirket taslaklarını kontrol edin." :
        "Transfer unconfirmed. Check the file and company drafts before retrying."));
    console.log(JSON.stringify(result));
    return;
  }
  if (cmd === "company" && language.argv[1] === "platform-template") {
    const { templateRequest, transferTemplate } = await import("./forge/team-template");
    const request = templateRequest(language.argv.slice(2));
    if (!request) usage("usage: braavo company platform-template save-or-replace-private <slug> <tenant> <company> <version> <name> <vendor> <description> --confirm | platform-template install <slug> <tenant> --confirm");
    const cfg = loadConfig();
    requireAuth(cfg);
    const result = await transferTemplate(cfg, request).catch(() => die(t("Template transfer unconfirmed. Check the library before retrying.")));
    console.log(JSON.stringify(result));
    return;
  }
  if (cmd === "code" && (language.argv[1] === "--draft-review" || language.argv[1] === "--draft-outcome")) {
    const { draftReviewCommand, draftReviewUsage } = await import("./forge/draft-review");
    // Both switches, and a person at the terminal: the password and the pairing words are typed, never passed in.
    if (process.env.BRAAVO_ARTIFACT_REVIEW !== "true" || process.env.BRAAVO_PAIRING_OWNER !== "1" || !process.stdin.isTTY || !process.stdout.isTTY)
      usage(draftReviewUsage);
    const cfg = loadConfig();
    requireAuth(cfg);
    const { readOwner } = await import("./forge/owner-prompt");
    const code = await draftReviewCommand(language.argv.slice(1), { cfg, config: CONFIG_DIR, read: readOwner,
      say: line => console.error(line), print: value => console.log(JSON.stringify(value)), gone: () => process.stdin.readableEnded || process.stdin.destroyed });
    if (code === undefined) usage(draftReviewUsage);
    process.exitCode = code;
    return;
  }
  if (cmd === "code" && language.argv.some(a => a.startsWith("--draft-"))) {
    const [, mode, name, dir, kind, revision] = language.argv;
    const stateOnly = mode === "--draft-state";
    if (language.argv.slice(2).some(a => a.startsWith("--") || !a.trim()) ||
        (stateOnly ? language.argv.length !== 4 : language.argv.length !== 6 ||
          !["--draft-check", "--draft-cancel"].includes(mode) || (kind !== "PLAN" && kind !== "SPEC"))) {
      usage("usage: braavo code --draft-state <name> <dir> | --draft-check|--draft-cancel <name> <dir> PLAN|SPEC <revision>");
    }
    const { draftState, draftInput } = await import("./daemon/draft-state");
    try {
      const store = draftState(CONFIG_DIR, dir, name);
      try {
        if (stateOnly) console.log(JSON.stringify(store.read()));
        else if (kind === "PLAN" || kind === "SPEC") {
          if (mode === "--draft-check") {
            if (process.stdin.isTTY) throw new Error();
            console.log(JSON.stringify(store.match(kind, revision, await draftInput(process.stdin))));
          } else {
            const cancelled = store.cancel(kind, revision);
            // Words that wait for the agent go with the draft they are about, also when Ctrl+C had already cancelled it.
            const last = store.read();
            const remarks = last.revision === revision && last.kind === kind ? (await import("./daemon/draft-remark")).openRemarks(CONFIG_DIR, false) : undefined;
            let forgotten = 0;
            try { forgotten = remarks?.forget(dir, name, kind) ?? 0; } finally { remarks?.close(); }
            if (!cancelled && !forgotten) throw new Error();
            console.log(JSON.stringify({ kind, revision, phase: "cancelled", localOnly: true, authorized: false }));
          }
        }
      } finally { store.close(); }
    } catch { die(t("Local draft unavailable or changed. Nothing sent or approved.")); }
    return;
  }
  if (cmd === "code" && language.argv.some(a => a === "--compare-runs" || a.startsWith("--compare-runs="))) {
    const [, mode, left, leftDir, right, rightDir, json] = language.argv;
    if (mode !== "--compare-runs" || ![6, 7].includes(language.argv.length) ||
        language.argv.slice(2, 6).some(a => a.startsWith("--") || !a.trim()) ||
        (json !== undefined && json !== "--json")) {
      usage("usage: braavo code --compare-runs <sessionA> <dirA> <sessionB> <dirB> [--json]");
    }
    const { compareRuns } = await import("./daemon/compare-runs");
    const { join } = await import("node:path");
    try {
      const folder = join(CONFIG_DIR, "checkpoints");
      // Refused input stops here, before anything is read from the platform.
      const result = compareRuns(folder, left, leftDir, right, rightDir);
      // EK2-08, OFF: null unless BRAAVO_USAGE_REPORTS=1.
      const checked = process.env.BRAAVO_USAGE_REPORTS === "1"
        ? await (await import("./daemon/code-accounts")).checkRuns(CONFIG_DIR, [left, right], loadConfig) : null;
      const accounted = checked && compareRuns(folder, left, leftDir, right, rightDir,
        { left: checked[0].record, right: checked[1].record, proven: checked.every(c => c.reason === null) });
      const accounting = accounted && "accounting" in accounted ? accounted.accounting : undefined;
      const { accountLines } = await import("./forge/run-accounts-view");
      const line = (side: string, r: typeof result.left) =>
        t("{0} · created {1}, modified {2}, unchanged {3}, unverified {4}", side, r.created, r.modified, r.unchanged, r.unverified);
      const s = result.shared;
      emit(flags, checked && accounting ? { ...result, accounting: { ...accounting,
        reasons: { left: checked[0].reason, right: checked[1].reason },
        unbilledCalls: { left: checked[0].unbilledCalls, right: checked[1].unbilledCalls } } } : result, () => [
        line("A", result.left), line("B", result.right),
        t("Shared paths · same {0}, different {1}, different base {2}, unverified {3}", s.same, s.different, s.differentBase, s.unverified),
        ...(checked && accounting ? accountLines(accounting, ...checked)
          : [t("Checkpointed text only. Task identity, model and cost are unverified.")]),
      ].join("\n"));
    } catch { die(t("Cannot compare these sessions. Check both IDs and their separate worktrees.")); }
    return;
  }
  // KOD-06, OFF: without the switch these are flags `code` does not know.
  if (cmd === "code" && workCopiesEnabled() && language.argv.some(a => /^--(copies|remove-copy)(=|$)/.test(a))) {
    return (await import("./daemon/work-copy-cli")).workCopiesCommand(language.argv, usage, die);
  }
  // KOD-02, OFF: the same.
  if (cmd === "code" && phoneCodeEnabled() && language.argv.some(a => /^--phone-(add|list|remove|questions|answer)(=|$)/.test(a))) {
    return (await import("./daemon/phone-code-cli")).phoneCodeCommand(language.argv, usage, die);
  }
  const riskView = flags["risk-labels"] === true;
  if (Object.keys(flags).some(k => k === "risk-labels" || k.startsWith("risk-labels="))) {
    if (!riskView || cmd !== "company" || positionals[0] !== "approvals" ||
        language.argv.filter(a => a === "--risk-labels").length !== 1 ||
        Object.keys(flags).some(k => !["company", "json", "risk-labels"].includes(k)) ||
        (flags.company !== undefined && !flag(flags, "company"))) {
      usage("usage: braavo company approvals [show <id>] --risk-labels [--company <id>] [--json]");
    }
  }
  if (cmd === "runs" && Object.keys(flags).some(k => k === "session-usage" || k.startsWith("session-usage="))) {
    const id = flag(flags, "session-usage");
    if (!usageId(id) || positionals.length || Object.keys(flags).some(k => k !== "session-usage" && k !== "json") ||
        language.argv.filter(a => a === "--session-usage").length !== 1 ||
        (flags.json !== undefined && (flags.json !== true || language.argv.filter(a => a === "--json").length !== 1))) {
      usage("usage: braavo runs --session-usage <runId> [--json]");
    }
    const cfg = loadConfig();
    requireAuth(cfg);
    const result = await apiFetch("/runs/" + id, {
      cfg, raw: true, fetchImpl: (url, init) => fetch(url, { ...init, cache: "no-store" }),
    });
    const valid = result.status === 200 && !!cfg.token && isConfigOwnerCurrent(cfg);
    const view = sessionUsage(id, valid ? result.body : null);
    // MAL-03: what the listed runs' receipts cover, when the server says so.
    const covered = "sessionId" in view ? sessionCoverageLines(result.body, hasSessionTotal(view)) : [];
    emit(flags, covered.length ? { ...view, coverage: sessionCoverageJson(result.body) } : view,
      () => [...sessionLines(view, getLocale()), ...covered].join("\n"));
    if (!valid) process.exitCode = 1;
    return;
  }
  if (cmd === "runs" && Object.keys(flags).some(k => k === "receipts" || k.startsWith("receipts="))) {
    const id = flag(flags, "receipts");
    if (!usageId(id) || positionals.length || Object.keys(flags).some(k => k !== "receipts" && k !== "json") ||
        language.argv.filter(a => a === "--receipts").length !== 1 ||
        (flags.json !== undefined && (flags.json !== true || language.argv.filter(a => a === "--json").length !== 1))) {
      usage("usage: braavo runs --receipts <runId> [--json]");
    }
    const cfg = loadConfig();
    requireAuth(cfg);
    const result = await apiFetch("/runs/" + id, {
      cfg, raw: true, fetchImpl: (url, init) => fetch(url, { ...init, cache: "no-store" }),
    });
    const valid = result.status === 200 && !!cfg.token && isConfigOwnerCurrent(cfg);
    const state = valid ? receiptState(id, result.body) : "invalid";
    if (state === "invalid") throw new ApiError(result.status, t("Could not read the receipts of this run."));
    const lines = receiptLines(id, result.body);
    emit(flags, receiptJson(id, result.body), () => (lines.length ? lines : [state === "absent" ? t("The server sent no receipts for this run.") : t("The receipts of this run are not known.")]).join("\n"));
    return;
  }
  if (cmd === "runs" && Object.keys(flags).some(k => k === "execution-host" || k.startsWith("execution-host="))) {
    const id = flag(flags, "execution-host");
    if (!id || !/^[A-Za-z0-9_-]{1,160}$/.test(id) || positionals.length ||
        Object.keys(flags).some(k => k !== "execution-host" && k !== "json") ||
        language.argv.filter(a => a === "--execution-host").length !== 1 ||
        (flags.json !== undefined && (flags.json !== true || language.argv.filter(a => a === "--json").length !== 1))) {
      usage("usage: braavo runs --execution-host <runId> [--json]");
    }
    const cfg = loadConfig();
    requireAuth(cfg);
    const result = await apiFetch(`/runs/${encodeURIComponent(id)}`, {
      cfg, raw: true, fetchImpl: (url, init) => fetch(url, { ...init, cache: "no-store" }),
    });
    if (result.status !== 200) throw new ApiError(result.status, t("Could not read the current run location."));
    // G21: only an explicit, current API claim is evidence. A missing
    // capability or a completed run cannot identify a computer.
    const { runHost } = await import("./forge/run-place");
    const executionHost = runHost(id, result.body);
    emit(flags, { executionHost }, () => executionHost === "server" ? t("Running on the server.")
      : executionHost === "computer" ? t("Running on your computer.") : t("Run location unknown."));
    return;
  }
  if (cmd === "skills" && language.argv.some((a, i) => a === "--import-from=micro-app" ||
      (a === "--import-from" && language.argv[i + 1] === "micro-app"))) {
    const dir = flag(flags, "dir");
    const review = flag(flags, "review-dir");
    const { policyTarget, policyRevision } = await import("./forge/bundle-policy");
    const expected = policyRevision.optional().safeParse(flags.revision);
    const policyFlags = ["company", "agent", "installation"].filter(k => flags[k] !== undefined);
    const policy = policyFlags.length === 3 && ["company", "agent", "installation"].every(k => typeof flags[k] === "string")
      ? policyTarget.safeParse({ companyId: flags.company, agentId: flags.agent, installationId: flags.installation })
      : { success: false as const };
    if ((flags["review-dir"] !== undefined && !review?.trim()) || language.argv[1] !== "catalog" || positionals.length !== 1 || !dir?.trim() ||
        flag(flags, "import-from") !== "micro-app" || (flags.json !== undefined && flags.json !== true) ||
        Object.keys(flags).some(k => !["dir", "import-from", "json", "review-dir", "company", "agent", "installation", "revision"].includes(k)) ||
        (policyFlags.length > 0 && !policy.success) ||
        !expected.success || (flags.revision !== undefined && !policy.success) ||
        language.argv.length !== (flags.json ? 7 : 6) + (review ? 2 : 0) + policyFlags.length * 2 + (flags.revision !== undefined ? 2 : 0)) {
      usage("usage: braavo skills catalog --import-from micro-app --dir <root> [--review-dir <folder-with-review.json>] [--company <id> --agent <id> --installation <id> [--revision <sha256>]] [--json]");
    }
    const { previewBundleWithText } = await import("./daemon/bundle-preview");
    let report: ReturnType<typeof previewBundleWithText>["report"]; let manifestText: string;
    try { ({ report, text: manifestText } = previewBundleWithText(dir, review)); }
    catch { die(t("Cannot preview this manifest. Check its version, format and permission fields.")); }
    const { permissionSummary } = await import("./permission-contract");
    if (!policy.success || !policy.data) {
      emit(flags, report, () => permissionSummary(report, getLocale() === "tr"));
      return;
    }
    // EK3-02: shared policy from the platform, off unless the preview switch is on.
    if (process.env.BRAAVO_MCP_AUTHORITY_PREVIEW !== "1") die(t("Platform MCP restriction preview is disabled."));
    const cfg = loadConfig();
    requireAuth(cfg);
    const { readBundlePolicy, unavailablePolicy, policySummary } = await import("./forge/bundle-policy");
    const connectors = report.schemaVersion === "2" ? report.connectorRequests.map(r => ({ provider: r.provider, scopes: r.scopes })) : [];
    const shared = report.schemaVersion === "2"
      ? await readBundlePolicy(cfg, manifestText, policy.data, connectors, expected.data).catch(() => unavailablePolicy())
      : unavailablePolicy();
    emit(flags, { ...report, policy: shared },
      () => permissionSummary(report, getLocale() === "tr") + "\n" + policySummary(shared, getLocale() === "tr"));
    // A pinned read that is not exactly that revision must not look like success to a script.
    if (expected.data && shared.status !== "available") process.exitCode = EXIT.VERIFICATION_FAILED;
    return;
  }
  if (cmd === "skills" && positionals[0] === "catalog") {
    const source = flag(flags, "import-from");
    const dir = flag(flags, "dir");
    const id = flag(flags, "external");
    const options = language.argv.filter(arg => arg.startsWith("--"));
    const allowed = id ? ["external", "json"] : ["import-from", "dir", "yes", "approval", "json"];
    if (positionals.length !== 1 || new Set(options).size !== options.length ||
        Object.keys(flags).some(k => !allowed.includes(k)) || (!id && (!dir || (source !== "claude" && source !== "codex")))) {
      usage("usage: braavo skills catalog --import-from claude|codex --dir <root> --yes | --external <id> [--json]");
    }
    if (!id) requireConfirmation(flags, t("import external catalog metadata"));
    const { importCatalog, readCatalog } = await import("./daemon/external-catalog");
    let report: ReturnType<typeof readCatalog>;
    try { report = id ? readCatalog(CONFIG_DIR, id) : importCatalog(dir!, CONFIG_DIR, source!); }
    catch { die(t("Cannot read or save this external catalog. Check the format and location.")); }
    emit(flags, report, () => [
      t("External catalog · unverified · no installation"),
      `${report.source} / ${report.catalog} · ${report.id}`,
      ...report.plugins.map(p => `  ${p.name}${p.version ? " @ " + p.version : ""}`),
    ].join("\n"));
    return;
  }
  if (cmd === "setup" && Object.keys(flags).some(k => k === "import-settings" || k.startsWith("import-settings="))) {
    const source = flag(flags, "import-settings");
    const dir = flag(flags, "dir");
    const options = language.argv.filter(a => a.startsWith("--"));
    if (!source || !dir || new Set(options).size !== options.length || positionals.length || Object.keys(flags).some(k => !["import-settings", "dir", "yes", "json", "approval"].includes(k))) {
      usage("usage: braavo setup --import-settings claude|codex|cursor|opencode --dir <settings-folder> --yes [--json]");
    }
    const { importSettings, savePreset } = await import("./daemon/settings-import");
    const preset = importSettings(dir, source);
    if (!preset) die(t("No supported settings found. Check the source folder, model and effort."));
    requireConfirmation(flags, t("save a local preset for {0}", preset.model));
    let id: string;
    try { id = savePreset(CONFIG_DIR, preset); }
    catch { die(t("Could not save the local preset. Existing settings were preserved.")); }
    emit(flags, { id, ...preset }, () => [
      t("Saved local preset for {0}. No credentials imported.", preset.model),
      ...(preset.effort ? [t("Requested effort: {0}. Unsupported models use their default.", preset.effort)] : []),
      `braavo code <task> --preset ${id}`,
    ].join("\n"));
    return;
  }
  if (cmd === "mcp" && positionals[0] === "restrictions") {
    if (process.env.BRAAVO_MCP_AUTHORITY_PREVIEW !== "1") die(t("Platform MCP restriction preview is disabled."));
    const { authorityTarget, readRestrictions } = await import("./forge/mcp-authority");
    const target = authorityTarget.safeParse({
      toolName: positionals[1], tenantId: flags.tenant, accountId: flags.account, companyId: flags.company,
      agentId: flags.agent, installationId: flags.installation, expectedRevision: flags.revision,
    });
    const options = language.argv.filter(a => a.startsWith("--"));
    // EK2-03: --ordered reads the server's ordered-rules verdict on its current
    // policy version (separate preview switch); --policy pins that version.
    const ordered = flags.ordered !== undefined;
    if (!target.success || language.argv[1] !== "restrictions" || positionals.length !== 2 ||
        (flags.json !== undefined && flags.json !== true) || new Set(options).size !== options.length ||
        (ordered && flags.ordered !== true) || (!ordered && flags.policy !== undefined) ||
        (flags.policy !== undefined && (typeof flags.policy !== "string" || !/^[1-9][0-9]{0,18}$/.test(flags.policy))) ||
        options.some(k => !["--tenant", "--account", "--company", "--agent", "--installation", "--revision", "--json", "--ordered", "--policy"].includes(k))) {
      usage("usage: braavo mcp restrictions <tool> --tenant <id> --account <id> --company <id> --agent <id> --installation <id> [--revision <sha256>] [--ordered [--policy <n>]] [--json]");
    }
    if (ordered && process.env.BRAAVO_ORDERED_RULES_PREVIEW !== "1") die(t("Platform MCP restriction preview is disabled."));
    const cfg = loadConfig();
    requireAuth(cfg);
    const read = async () => {
      if (!ordered) return readRestrictions(cfg, target.data);
      const { orderedTarget, readOrderedVerdict } = await import("./forge/ordered-verdict");
      return readOrderedVerdict(cfg, orderedTarget.parse({ ...target.data, expectedPolicy: flags.policy }));
    };
    const report = await read().catch(() =>
      die(t("Current MCP restrictions could not be verified. No tool was run."), EXIT.VERIFICATION_FAILED));
    const label = (value: typeof report.effective) => value === "deny" ? t("Blocked") : t("Approval required");
    emit(flags, report, () => [
      t("Platform tool {0} · Baseline {1} · Effective {2}", report.toolName, label(report.baseline), label(report.effective)),
      // The ordered verdict's line names both pinned values: authorization/policy.
      t("Revision {0} · No access granted. No tool was run.",
        report.authorizationRevision + ("policyRevision" in report ? "/" + report.policyRevision : "")),
    ].join("\n"));
    return;
  }
  if (cmd === "code" && language.argv.some(a => /^--(save-review|reopen-review|rewind)(=|$)/.test(a))) {
    const opening = flags["reopen-review"] !== undefined;
    const key = opening ? "reopen-review" : "save-review";
    const id = flag(flags, key);
    const dir = flag(flags, "dir");
    const view = opening && !positionals.length;
    const opts = language.argv.filter(a => a.startsWith("--"));
    if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || (flags.dir !== undefined && !dir?.trim()) ||
        new Set(opts).size !== opts.length || opts.some(k => !["--" + key, "--dir", view ? "--rewind" : "--model"].includes(k)) ||
        (view ? flags.rewind !== undefined && !flag(flags, "rewind") :
          positionals[0] === "undo" || !positionals.join(" ").trim() ||
          !/^(OLLAMA|LMSTUDIO)\/[^\s]+$/i.test(flag(flags, "model") ?? "") || /cloud/i.test(flag(flags, "model") ?? ""))) {
      usage("usage: braavo code <task> --save-review <id> --model PROVIDER/model | code [task] --reopen-review <id> [--rewind <revision> | --model PROVIDER/model] [--dir <path>]");
    }
    if (view) {
      console.error(t("Rewind restores the last edit and removes dialogue from that turn onward. Shell and hook effects cannot be undone."));
      const { savedReview } = await import("./daemon/saved-review");
      try {
        const saved = savedReview(CONFIG_DIR, dir ?? process.cwd(), id, false);
        try {
          const revision = flag(flags, "rewind");
          if (revision) await reviewedRestore(reply => saved.rewind(revision, reply));
          console.log(JSON.stringify(saved.view()).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, c =>
            "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
        } finally { saved.close(); }
      } catch (error) {
        if (error instanceof ConfirmationRequiredError) throw error;
        die(t("Review unavailable. Check files, history and revision before retrying."));
      }
      return;
    }
  }
  let cfg: Config;
  try { cfg = loadConfig(); }
  catch (error) {
    // The first run meets this before anything else: the folder, said in words.
    if (cmd !== "setup" || !(error as NodeJS.ErrnoException).code) throw error;
    die(t("Cannot use the folder {0}. Make sure it is a folder you can write to.", CONFIG_DIR));
  }
  const requestedApi = flag(flags, "api");
  const allowCustomHost = flags["allow-custom-host"] === true;
  if (requestedApi || allowCustomHost) {
    // BR-P0-004 — changing the API host is a trust decision, so it is made
    // HERE, once, and persisted next to the host it applies to. A later --api
    // pointing at a DIFFERENT unknown host is a fresh decision and must be
    // opted into again; apiFetch enforces this on every call.
    // A retry can opt into the URL already selected by config/defaults without
    // spelling --api again. An explicit --api still resets previous consent.
    if (requestedApi) cfg.apiUrl = requestedApi;
    cfg.allowCustomHost = allowCustomHost ? true : undefined;
    const c = classifyApiHost(cfg.apiUrl);
    if (c.kind === "custom") {
      // Name the exact origin BEFORE any credential is sent, so the user can
      // see where their password would go. `origin` deliberately omits path
      // and query, which can carry a token.
      ui.warn(
        t("API host is not an official Braavolabs address: {0}", c.origin) +
          (!c.https
            ? t(" — plaintext HTTP; credentials will be refused. Use https://.")
            : cfg.allowCustomHost
            ? t(" — allowed by --allow-custom-host.")
            : t(" — credentials will be refused. Re-run with --allow-custom-host if you self-host.")),
      );
    }
    saveConfig(cfg);
  }

  switch (cmd) {
    case "login": {
      const token = flag(flags, "token");
      if (token) {
        invalidateSession(cfg);
        if (otherTenant(cfg.token, token)) delete cfg.defaultCompany;
        cfg.token = token;
        cfg.refreshToken = undefined;
        saveConfig(cfg);
        await endAccessOfOthers(cfg, ui);
        ui.ok(t("Token saved · {0}", cfg.apiUrl));
        return;
      }
      const owner = captureConfigOwner(cfg);
      const email = flag(flags, "email") ?? (await prompt(t("Email: ")));
      const password = flag(flags, "password") ?? (await promptHidden(t("Password: ")));
      if (captureConfigOwner(cfg).nonce !== owner.nonce) throw new SessionChangedError();
      const d = await login(cfg, { email, password }, {
        // Without a terminal nobody can answer: the sign-in then ends with a sentence instead of waiting.
        askCode: process.stdin.isTTY && process.stdout.isTTY ? async notice => { console.log(notice); return promptCode(t("Code: ")); } : undefined,
      });
      if (!commitLoginIfCurrent(cfg, { token: d.token, refreshToken: d.refreshToken }, owner)) {
        throw new SessionChangedError();
      }
      invalidateSession(cfg);
      await endAccessOfOthers(cfg, ui);
      ui.ok(t("Logged in as {0} · {1}", d.user?.email ?? email, d.tenant?.name ?? cfg.apiUrl));
      return;
    }

    case "logout": {
      // Clear locally before awaiting best-effort server-side revocation.
      const departing = { ...cfg };
      invalidateSession(cfg);
      cfg.token = undefined;
      cfg.refreshToken = undefined;
      clearConfig();
      // EK1-06: what other tools were given ends with the sign-in, also while no daemon runs. A running one sees it within a second.
      try { (await import("./daemon/gateway-store")).endAllAccess(daemonPaths().dir, "signed-out"); }
      catch { console.error(ui.fail(t("The access of other tools could not be ended in its file. Run braavo logout again."))); }
      if (departing.token || departing.refreshToken) {
        try {
          await logout(departing);
        } catch {
          /* offline / expired — local credentials are already cleared */
        }
      }
      ui.ok(t("Logged out."));
      return;
    }

    case "use": {
      const company = positionals[0];
      if (!company) usage("usage: braavo use <companyId>");
      cfg.defaultCompany = company;
      saveConfig(cfg);
      ui.ok(t("Default company set: {0}", company));
      return;
    }

    case "ask": {
      requireAuth(cfg);
      let query = positionals.join(" ").trim();
      if (!query) usage('usage: braavo ask "<question>" [--company <id>] [--models PROVIDER/model,...] [--repo]');
      const repoBlock = resolveRepoBlock(flags.repo !== undefined, die, ui);
      if (repoBlock) query = prependRepoContext(repoBlock, query);
      const companyId = flag(flags, "company") ?? cfg.defaultCompany;
      if (!companyId) usage(t("No company. Run: braavo use <companyId>  (or pass --company <id>)"));

      // Explicit pairs prevent ambiguous aliases and silent provider substitution.
      const modelsFlag = flag(flags, "models");
      let selections: NonNullable<Parameters<typeof startCompare>[1]["selections"]> | undefined;
      if (flags.models !== undefined) {
        selections = (modelsFlag ?? "").split(",").map(value => {
          const separator = value.trim().indexOf("/");
          if (separator <= 0 || separator === value.trim().length - 1) usage(t("--models requires PROVIDER/model pairs, e.g. OPENAI/gpt-6-sol"));
          return { provider: value.trim().slice(0, separator).toUpperCase(), model: value.trim().slice(separator + 1) };
        });
        if (selections.length > 3 || new Set(selections.map(s => JSON.stringify(s))).size !== selections.length) usage(t("--models requires 1..3 distinct PROVIDER/model pairs"));
        if (effort === "low" || effort === "medium" || effort === "high") {
          selections = selections.map(selection => ({...selection, reasoningEffort: effort}));
        }
      }
      const n = selections?.length ?? 3;
      const spin = ui.spinner(t("asking models ({0})…", numberText(n)));
      let sessionId: string | undefined;
      try {
        const session = await interruptible(() => sessionId
          ? t("Stopped waiting. Research may still be running; cancel explicitly: {0}", `braavo cancel ${sessionId} --yes`)
          : t("Stopped waiting. The compare request may have started; inspect research sessions before retrying."), async signal => {
          const stub = await startCompare(cfg, { companyId, query, selections }, { signal });
          sessionId = stub.id;
          spin.update(`${t("asking models ({0})…", numberText(n))} (${stub.id})`);
          return pollCompare(cfg, stub.id, {
            signal,
            onTick: (status) => spin.update(`${t("asking models ({0})…", numberText(n))} (${statusText(status)})`),
          });
        });
        spin.stop();
        if (String(session.status) !== "COMPLETED") {
          throw new ApiError(502, `${t(session.status === "CANCELLED" ? "Compare cancelled" : "Compare failed")}${session.error || session.errorReason ? `: ${reasonWords(session.error, session.errorReason)}` : ""}`);
        }
        for (const line of renderCompareLines(ui, session)) console.log(line);
      } catch (e) {
        spin.stop();
        // The research goes on without this line, so "try again" would pay for a second one.
        const lost = sessionId ? lostReason(e) : null;
        throw lost ? withOutcome(e, t("Stopped waiting. Research may still be running; cancel explicitly: {0}", "braavo cancel " + sessionId + " --yes"), lost) : e;
      }
      return;
    }

    case "cancel": {
      requireAuth(cfg);
      const id = positionals[0];
      if (!id) usage("usage: braavo cancel <researchId> --yes [--json]");
      requireConfirmation(flags, t("cancel research session {0}", id));
      const result = await cancelCompare(cfg, id);
      emit(flags, { id, action: "cancel", result }, () => `${statusText(result.status)}  ${id}`);
      return;
    }

    case "cascade": {
      requireAuth(cfg);
      const promptText = positionals.join(" ").trim();
      if (!promptText) usage('usage: braavo cascade "<question>" [--threshold <0-1>] [--second-opinion] [--budget <usd>]');
      const params: Parameters<typeof cascade>[1] = { prompt: promptText };
      const threshold = flag(flags, "threshold");
      if (threshold) params.confidenceThreshold = Number(threshold);
      if (has(flags, "second-opinion")) params.secondOpinion = true;
      const budget = flag(flags, "budget");
      if (budget) params.budgetUsdCap = Number(budget);

      const spin = ui.spinner(t("cascading…"));
      try {
        const res = await interruptible(() => t("Local waiting has a deadline. Remote work may continue after cancellation or timeout."), signal => cascade(cfg, params, { signal }));
        spin.stop();
        for (const line of renderCascadeLines(ui, res)) console.log(line);
      } catch (e) {
        spin.stop();
        for (const line of renderStoppedAnswer(ui, e)) console.log(line);
        throw e;
      }
      return;
    }

    case "savings": {
      requireAuth(cfg);
      const daysFlag = flag(flags, "days");
      const days = daysFlag ? Number(daysFlag) : undefined;
      const data = await savings(cfg, { days });
      for (const line of renderSavingsTable(ui, data)) console.log(line);
      return;
    }

    case "media-key": {
      // braavo media-key <add|list|rm> — manage tenant-scoped media BYOK keys
      // (server-side, encrypted). Separate from `braavo keys` (direct-lane local
      // keychain) because media generation bills the server-stored key.
      requireAuth(cfg);
      const sub = positionals[0];
      if (callerIdentityEnabled() && (sub === "grants" || sub === "grant" || sub === "revoke")) {
        return await callerGrantsCommand(cfg, positionals, flags, usage);
      }
      if (sub === "list") {
        const cat = await mediaCatalog(cfg);
        console.log(ui.primary(`── ${t("media provider keys")} ──`));
        for (const p of cat?.providers ?? []) {
          console.log(p?.configured ? `  ${ui.primary(p.provider)} ${ui.dim(p.keyMasked ?? "")}` : `  ${ui.dim(`${p.provider} — ${t("no key")}`)}`);
        }
        return;
      }
      const provider = (positionals[1] ?? "").toUpperCase();
      if (!["FAL", "GOOGLE_TTS", "ELEVENLABS"].includes(provider)) {
        usage("usage: braavo media-key add <FAL|GOOGLE_TTS|ELEVENLABS> <secret>  |  braavo media-key rm <provider>  |  braavo media-key list");
      }
      if (sub === "add") {
        const secret = positionals[2];
        if (!secret) usage(`usage: braavo media-key add ${provider} <secret>`);
        const r = await mediaKeyPut(cfg, provider, secret);
        console.log(ui.primary(`✓ ${t("Stored {0} key {1}", provider, ui.dim(r?.keyMasked ?? ""))}`));
      } else if (sub === "rm") {
        await mediaKeyDelete(cfg, provider);
        console.log(ui.primary(`✓ ${t("Removed {0} key.", provider)}`));
      } else {
        usage("usage: braavo media-key <add|list|rm> …");
      }
      return;
    }

    case "image": {
      requireAuth(cfg);
      const prompt = positionals.join(" ").trim();
      if (!prompt) usage('usage: braavo image "<prompt>" [--model fal-ai/flux/schnell|dev] [--n 1] [--size 1024x1024] [--yes]');
      const model = flag(flags, "model") ?? IMAGE_MODELS[0];
      if (!(IMAGE_MODELS as readonly string[]).includes(model)) usage(t("--model must be one of: {0}", IMAGE_MODELS.join(", ")));
      const n = Number(flag(flags, "n") ?? 1);
      if (!Number.isInteger(n) || n < 1 || n > 4) usage(t("--n must be an integer 1..4"));
      let size: { width: number; height: number };
      try {
        size = parseSize(flag(flags, "size"));
      } catch (e) {
        usage((e as Error).message);
        return;
      }
      const body = { kind: "image", model, prompt, n, width: size.width, height: size.height };
      const preview = await mediaPreview(cfg, body);
      const optedIn = has(flags, "yes");
      for (const line of renderMediaPreview(ui, preview?.estimate, !!preview?.keyConfigured, optedIn)) console.log(line);
      if (!optedIn) return;
      const spin = ui.spinner(t("generating image…"));
      const res = await mediaGenerate(cfg, { ...body, acknowledgedCostUsd: estimateUsd(preview?.estimate) });
      spin.stop();
      // A 402 with a code is a reached spending limit, not a missing key.
      if (res.status === 402 && !res.body?.code) die(res.body?.message ?? t("No {0} media key — run: braavo media-key add {0} <secret>", "FAL"));
      if (res.status === 400 && res.body?.code === "COST_ACK_REQUIRED") {
        for (const line of renderMediaPreview(ui, res.body?.estimate, true, false)) console.log(line);
        die(t("cost changed since preview — re-run to acknowledge the new estimate"));
      }
      if (res.status < 200 || res.status >= 300) die(t("generation failed ({0}): {1}", res.status, refusalWords(serverError(res.status, res.body, res.statusText))));
      for (const line of renderImageResult(ui, res.body?.result)) console.log(line);
      return;
    }

    case "voice": {
      requireAuth(cfg);
      const text = positionals.join(" ").trim();
      if (!text) usage('usage: braavo voice "<text>" [--provider GOOGLE_TTS|ELEVENLABS] [--voice <name>] [--model <id>] [--out voice.mp3] [--yes]');
      const provider = (flag(flags, "provider") ?? TTS_PROVIDERS[0]).toUpperCase();
      if (!(TTS_PROVIDERS as readonly string[]).includes(provider)) usage(t("--provider must be one of: {0}", TTS_PROVIDERS.join(", ")));
      const voice = flag(flags, "voice");
      const model = flag(flags, "model");
      const body: Record<string, unknown> = { kind: "tts", provider, text };
      if (voice) body.voice = voice;
      if (model) body.model = model;
      const preview = await mediaPreview(cfg, body);
      const optedIn = has(flags, "yes");
      for (const line of renderMediaPreview(ui, preview?.estimate, !!preview?.keyConfigured, optedIn)) console.log(line);
      if (!optedIn) return;
      const spin = ui.spinner(t("synthesizing…"));
      const res = await mediaGenerate(cfg, { ...body, acknowledgedCostUsd: estimateUsd(preview?.estimate) });
      spin.stop();
      // A 402 with a code is a reached spending limit, not a missing key.
      if (res.status === 402 && !res.body?.code) die(res.body?.message ?? t("No {0} media key — run: braavo media-key add {0} <secret>", provider));
      if (res.status === 400 && res.body?.code === "COST_ACK_REQUIRED") {
        for (const line of renderMediaPreview(ui, res.body?.estimate, true, false)) console.log(line);
        die(t("cost changed since preview — re-run to acknowledge the new estimate"));
      }
      if (res.status < 200 || res.status >= 300) die(t("generation failed ({0}): {1}", res.status, refusalWords(serverError(res.status, res.body, res.statusText))));
      const audioB64 = res.body?.result?.audioBase64;
      if (!audioB64) die(t("no audio in response"));
      const out = flag(flags, "out") ?? "voice.mp3";
      writeFileSync(out, decodeAudio(audioB64));
      console.log(ui.primary(`── ${t("saved")} ──`));
      console.log(ui.steel(`  ${out} ${ui.dim(`(${t("chars")}: ${numberText(res.body?.result?.chars ?? text.length)} · ${res.body?.result?.mime ?? "audio/mpeg"})`)}`));
      return;
    }

    case "local": {
      let query = positionals.join(" ").trim();
      if (!query) usage('usage: braavo local "<question>" [--model <name>] [--host <url>] [--repo]');
      const repoBlock = resolveRepoBlock(flags.repo !== undefined, die, ui);
      if (repoBlock) query = prependRepoContext(repoBlock, query);
      const host = resolveOllamaHost(flag(flags, "host"));
      const spin = ui.spinner(t("asking local model…"));
      try {
        const res = await interruptible(() => t("Local waiting has a deadline. Remote work may continue after cancellation or timeout."), async signal => {
          const model = await resolveOllamaModel(host, flag(flags, "model"), { signal });
          spin.update(t("asking {0}…", model));
          return ollamaChat(host, model, query, { signal });
        });
        spin.stop();
        console.log(res.content);
      } catch (e) {
        spin.stop();
        if (e instanceof OllamaUnreachableError) die(e.message);
        throw e;
      }
      return;
    }

    case "direct": {
      const provider = keyName(positionals[0] ?? "");
      let query = positionals.slice(1).join(" ").trim();
      if (!provider || !query) usage('usage: braavo direct <provider> "<question>" [--model <name>] [--repo]');
      if (!isDirectProvider(provider)) {
        usage(t("Unknown provider {0}. Supported: {1}", provider, DIRECT_PROVIDERS.join(", ")));
      }
      const repoBlock = resolveRepoBlock(flags.repo !== undefined, die, ui);
      if (repoBlock) query = prependRepoContext(repoBlock, query);
      const store = makeKeyStore();
      const apiKey = store.get(provider);
      if (!apiKey) die(t("no key — braavo keys add {0}", provider));
      const model = flag(flags, "model") ?? DIRECT_DEFAULT_MODEL[provider];
      const spin = ui.spinner(t("asking {0}…", `${provider}/${model}`));
      try {
        const res = await interruptible(() => t("Local waiting has a deadline. Remote work may continue after cancellation or timeout."), signal => directChat(provider, apiKey, model, query, { signal }));
        spin.stop();
        console.log(res.content);
      } catch (e) {
        spin.stop();
        if (e instanceof DirectApiError) die(`${e.provider} ${e.status}: ${e.message}`);
        throw e;
      }
      return;
    }

    case "setup": {
      // FK-10: everything runs on the user's own keys or local models (K3), so the first run must
      // say plainly what is there and what to do next. Reads key names only, never values.
      const { detectUserModels } = await import("./daemon/chat");
      const { suggestModel } = await import("./core/templates");
      if (flags.host !== undefined && !flag(flags, "host")?.trim()) usage("usage: braavo setup [--check-local] [--host <url>] [--json]");
      const host = resolveOllamaHost(flag(flags, "host"));
      const live = runningDaemon(daemonPaths());
      const { readSetupKeys } = await import("./forge/setup-keys");
      const stored = readSetupKeys();
      if ("badFile" in stored) die(t("Cannot read the key file {0}. Fix it or move it away, then add your keys again.", stored.badFile));
      const { names: keyNames, unreadable } = stored;
      const sizes = has(flags, "check-local") ? new Map<string, number>() : undefined;
      const user = await detectUserModels(keyNames, { ollamaHost: host, sizes });
      const { assessLocal, explainFit } = await import("./forge/model-fit");
      if (sizes) {
        for (const provider of ["OLLAMA", "LMSTUDIO"] as const) {
          user.local[provider] = user.local[provider].filter(name => !/[\s\p{Cc}\p{Cf}]/u.test(name));
        }
      }
      const fit = sizes && await assessLocal(host, user.local.OLLAMA, sizes);
      // Keep the inventory intact. Only eligible models enter the tier policy.
      const eligible = fit ? { keys: user.keys, local: { OLLAMA: fit.recommended ? [fit.recommended] : [] } } : user;
      const suggestions = Object.fromEntries((["strong", "mid", "light", "analysis"] as const).map(tier => [tier, suggestModel(tier, eligible)]));
      const usable = Object.values(suggestions).some(x => x.status === "ok");
      // A stored key whose provider has no default model: the next step is to name one. The local
      // runner does not call GOOGLE or CUSTOM (daemon/provider.ts), so no task command is named for them.
      const needsModel = Object.values(suggestions).some(x => x.status === "model-required");
      const unnamed = needsModel ? [...user.keys].find(p => !["OLLAMA", "LMSTUDIO", "GOOGLE", "CUSTOM"].includes(p)) : undefined;
      const noRunner = needsModel && !unnamed ? [...user.keys].find(p => p === "GOOGLE" || p === "CUSTOM") : undefined;
      // With no local model there is nothing the memory check can speak about.
      const checked = fit && (fit.rows.length > 0 || user.local.LMSTUDIO.length > 0);
      const data = { daemon: live ?? null, keys: keyNames, local: user.local, suggestions, usable, ...(unreadable.length && { unreadable }), ...(fit && { fit }) };
      emit(flags, data, () => {
        const ok = (b: boolean) => (b ? "✓" : "–");
        const out = [
          `${ok(Boolean(live))} ${live ? t("Daemon running · pid {0} · port {1}", live.pid, live.port) : `${t("Daemon is not running.")} braavo daemon start`}`,
          `${ok(keyNames.length > 0)} ${keyNames.length ? t("Keys: {0}", keyNames.join(", ")) : t("No keys yet: braavo keys add <provider>")}`,
          ...(unreadable.length ? [`– ${t("Stored keys that cannot be read: {0}. Add them again: braavo keys add <provider>", unreadable.join(", "))}`] : []),
          ...(["OLLAMA", "LMSTUDIO"] as const).map(p => `${ok(user.local[p].length > 0)} ${user.local[p].length ? t("Local models ({0}): {1}", p === "OLLAMA" ? "Ollama" : "LM Studio", user.local[p].slice(0, 6).join(", ")) : t("{0} is not reachable or has no models", p === "OLLAMA" ? "Ollama" : "LM Studio")}`),
          ...(fit ? explainFit(fit, user.local.LMSTUDIO) : []),
          "", t("Suggested models"),
          ...Object.entries(suggestions).map(([tier, x]) => `  ${tier.padEnd(9)} ${x.status === "ok" ? `${x.provider}/${x.model}` : x.status === "model-required" ? `${x.provider}/? (--model)` : "—"}`),
          "",
          checked && usable ? t("Estimate only. Select the model explicitly. Automatic selection is unchanged.") :
          usable ? t("Next: {0}", live ? 'braavo company init "<name>" --watch <urls>' : "braavo daemon start") :
          unnamed ? t("No model is picked for {0}. Name one when you run a task: {1}", unnamed, `braavo code <task> --model ${unnamed}/<model>`) :
          noRunner ? t("Tasks on this computer cannot use a {0} key yet. Add another provider's key or pull a local model: {1}", noRunner, "braavo models pull qwen3:8b") :
          checked ? t("No recommendation. Check memory and model capabilities.") : t("No usable model yet. Add a key or pull a local model: {0}", "braavo models pull qwen3:8b"),
        ];
        return out.join("\n");
      });
      return;
    }

    case "skills": {
      // Plan 5.3: SKILL.md skills for agents. Reads the folders directly (no daemon needed);
      // the working directory counts as a project for this call.
      const { SkillRegistry, SkillError } = await import("./daemon/skills");
      const registry = new SkillRegistry(`${CONFIG_DIR}/skills`, `${CONFIG_DIR}/skills.json`);
      const action = positionals[0] ?? "list";
      if (action === "inspect" && has(flags, "project-formats")) {
        const { inspectProject } = await import("./daemon/project-formats");
        const report = inspectProject(process.cwd());
        emit(flags, report, () => [
          t("Local project inventory. No scripts executed."),
          ...report.instructions.map(i => t("{0} · {1} characters", i.file, i.characters)),
          ...report.skills.map(s => `${s.file} · ${s.name}`),
          ...(!report.skills.length && !report.instructions.length ? [t("No readable project formats found.")] : []),
          ...(report.limited ? [t("Skill scan incomplete.")] : []),
        ].join("\n"));
        return;
      }
      // Community skills: the registry on the platform; packages are signature-checked before anything is written.
      const market = await import("./daemon/skill-market");
      const skillsUsage = market.skillsUsage();
      const skillsDir = `${CONFIG_DIR}/skills`;
      market.loadKeyRotation(skillsDir);
      const pub = (path: string) => apiFetch(path, { cfg, auth: false });
      const syncKey = () => market.syncKeyRotation(skillsDir, () => market.fetchKeyRotation(path => apiFetch(path, { cfg, auth: false, raw: true })));
      // What a fresh list revokes is switched off at once, whichever command fetched it.
      const learnRevocations = (list: import("./daemon/skill-market").RevocationList) => {
        const entries = market.saveRevocations(skillsDir, list);
        const off = market.applyRevocations(skillsDir, entries);
        if (off.length) console.error(t("Revoked and switched off: {0}", off.join(", ")));
        return entries;
      };
      const freshRevocations = async () => {
        // Installing wants a list at most an hour old; otherwise fetch and verify a new one.
        const cached = market.cachedRevocations(skillsDir, 60 * 60_000);
        if (cached) return cached.entries;
        const list = await pub("/skills/revocations") as import("./daemon/skill-market").RevocationList;
        return learnRevocations(list);
      };
      const permissionLine = (list: string[]) => `${t("Skill permissions ({0})", list.length)}: ${list.join(", ")}`;
      // The platform approves exactly these permissions, so they are shown even with --yes or --json.
      const confirmed = async (question: string, permissions?: string[]) => {
        if (permissions) console.error(permissionLine(permissions));
        if (has(flags, "yes")) return true;
        if (!process.stdin.isTTY) die(t("Confirmation needed: run in a terminal or pass --yes."));
        return /^(y|yes|e|evet)$/i.test(await prompt(`${question} [y/N] `));
      };
      const { registryText: display, registryLine: line } = market;
      const installFromRegistry = async (name: string, version?: string, previous?: string) => {
        const info = await pub(`/skills/${encodeURIComponent(name)}`);
        const v = version ?? info.latest?.version;
        if (!v) die(t("No such skill: {0}", name));
        const pkg = await pub(`/skills/${encodeURIComponent(name)}/versions/${encodeURIComponent(v)}`);
        const verified = market.verifyPackage(pkg, { name, version: v });
        const { manifest, files } = verified;
        const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? String(n) : "?";
        const skillSource = files.find(f => f.path === "SKILL.md")!.content;
        const skillMd = display(skillSource);
        const permissions = market.requirePermissions(skillSource, manifest.name, manifest.version);
        if (!has(flags, "json")) {
          console.log([`${manifest.name}@${v} · ${manifest.trust} · ${manifest.publisher} · ${t("downloads: {0}", count(info.downloads))} · ${t("open reports: {0}", count(info.openReports))}`,
            `files: ${files.map(f => line(f.path)).join(", ")}`, "", skillMd].join("\n"));
          if (previous !== undefined) {
            const { diffLines } = await import("./forge/monitor");
            const d = diffLines(display(previous), skillMd);
            console.log(["", t("Changes in SKILL.md:"), ...d.removed.map(l => `- ${l}`), ...d.added.map(l => `+ ${l}`)].join("\n"));
          }
        }
        if (!(await confirmed(t("Install {0}? Its instructions go into the prompts of agents you give it to.", `${name}@${v}`), permissions))) die(t("Not installed."));
        if (market.isRevoked(await freshRevocations(), verified.manifest)) die(t("{0} was revoked by the registry; not installed.", `${name}@${v}`));
        return { dir: await market.installPackage(skillsDir, verified, pkg, undefined, undefined, undefined, { cfg }), version: v };
      };
      try {
        if (action === "list") {
          const skills = registry.list([process.cwd()]);
          emit(flags, { skills, projects: registry.config().projects }, () => skills.length
            ? skills.map(s => `${s.name.padEnd(28)} ${s.source.padEnd(8)} ${line(s.description).slice(0, 100)}`).join("\n")
            : t("No skills yet. Put a folder with SKILL.md in {0}, or run: braavo skills add-dir <project>", `${CONFIG_DIR}/skills`));
          return;
        }
        if (action === "show") {
          const skill = positionals[1] ? registry.get(positionals[1], [process.cwd()]) : null;
          if (!skill) die(t("No such skill: {0}", positionals[1] ?? ""));
          emit(flags, skill, () => [`${skill!.name} · ${skill!.source} · ${line(skill!.dir)}`, line(skill!.description), ...(skill!.files.length ? [`files: ${skill!.files.map(line).join(", ")}`] : []), "", display(skill!.body)].join("\n"));
          return;
        }
        if (action === "rotate") {
          // Switch trust to the pinned standby key with a rotation signed by it (EK3-01 J); file path only, no network.
          if (!positionals[1]) die("usage: braavo skills rotate <rotation.json>");
          const { readFileSync } = await import("node:fs");
          let parsed: unknown;
          try { parsed = JSON.parse(readFileSync(positionals[1]!, "utf8")); } catch { die("cannot read a key rotation from that file"); }
          market.acceptKeyRotation(skillsDir, parsed as import("./daemon/skill-registry-pins").KeyRotation);
          emit(flags, { rotated: true }, () => "Registry key rotated to the standby key.");
          return;
        }
        const resultLines = (p: { run: { resultStatus: string | null } }) => p.run.resultStatus === "UNVERIFIED"
          ? [t("Note: no code change, test or pull request confirmed the result. It rests on this review alone.")] : [];
        const statementLines = (d: { platformCheck: "verified" | "unchecked" | "none"; reviewerSetUpAgents: boolean | null; jobCreatorUnknown: boolean | null }) => [
          d.platformCheck === "verified" ? t("The platform signed a statement about this run, and its signature verifies.")
            : d.platformCheck === "unchecked" ? t("The platform signed a statement about this run. Its signature was not checked: there is no key for it here.")
            : t("The platform signed no statement about this run."),
          ...(d.platformCheck === "none" ? [] : [t("That statement is about the run. It does not cover the text of SKILL.md.")]),
          ...(d.reviewerSetUpAgents ? [t("Note: the reviewer also set up or changed an agent that worked in this run.")] : []),
          ...(d.platformCheck !== "none" && d.reviewerSetUpAgents === null ? [t("Note: the platform has no record of who set up an agent that worked in this run.")] : []),
          ...(d.jobCreatorUnknown ? [t("Note: the platform has no record of who created this job.")] : []),
        ];
        if (action === "check-draft") {
          // MAL-12: does a draft folder still agree with itself and with what the platform signed? Reads files only: no login, no network.
          const platformKey = flag(flags, "platform-key");
          if (positionals.length !== 2 || !positionals[1] || Object.keys(flags).some(k => !["platform-key", "json"].includes(k)) || flags["platform-key"] === true || flags["platform-key"] === "") {
            return usage("usage: braavo skills check-draft <folder> [--platform-key <base64>] [--json]");
          }
          const { checkDraft, draftExit } = await import("./skill-market/from-run");
          const { builtinPins } = await import("./daemon/skill-registry-pins");
          const { platformCheck, publicKey, ...checked } = checkDraft(positionals[1], platformKey, market.builtinPin());
          const trusted = !!publicKey && publicKey === market.builtinPin();
          process.exitCode = draftExit(platformCheck, !!builtinPins().active);
          emit(flags, { ...checked, platformStatement: platformCheck, signed: !!publicKey, trusted, ...(publicKey ? { publicKey } : {}) }, () => [
            t("Draft {0}: its files, permissions and provenance agree.", `${checked.name}@${checked.version}`),
            permissionLine(checked.permissions),
            t("Reviewed by {0} on {1}.", checked.provenance.review.reviewer, dateText(checked.provenance.review.reviewedAt)),
            ...resultLines(checked.provenance),
            ...statementLines({ ...checked, platformCheck }),
            ...(process.exitCode === EXIT.VERIFICATION_FAILED ? [t("NOT CHECKED: this draft names {0} as its platform, and no key here confirms that.", checked.provenance.source)] : []),
            !publicKey ? t("The package is not signed.") : trusted ? t("Signed with this build's registry key.") : t("Signed with a key that this build does not trust."),
          ].join("\n"));
          return;
        }
        if (action === "from-run") {
          // MAL-12: a reviewed, successful run becomes a skill draft in a new folder. Installs nothing; signs only with the key file named here.
          const options = ["name", "out", "playbook", "version", "description", "sign-key", "publisher"];
          const [name, out, playbook, version, description, signKey, publisher] = options.map(o => flag(flags, o));
          if (positionals.length !== 2 || !name || !out || Object.keys(flags).some(k => ![...options, "json", "api", "allow-custom-host"].includes(k)) ||
              [...options, "api"].some(o => flags[o] === true || flags[o] === "") || !signKey !== !publisher) {
            return usage("usage: braavo skills from-run <runId> --name <name> --out <new-folder> [--playbook <id>] [--version <v>] [--description <text>] [--sign-key <file> --publisher <handle>] [--json]");
          }
          const draft = await import("./skill-market/from-run");
          const { RequestTimeoutError } = await import("./forge/request-scope");
          draft.checkRequest({ name, version, description });
          requireAuth(cfg);
          // The official platform signs its statement about the run with the registry key. Without a connection the next request says so.
          if (classifyApiHost(cfg.apiUrl).kind === "official") await syncKey().catch(e => { if (e instanceof market.KeyAnswerUnclear) die(e.message, EXIT.API); if (e instanceof market.MarketError) throw e; });
          const source = await draft.loadReviewedRun(
            path => apiFetch(path, { cfg, raw: true, fetchImpl: (url, init) => fetch(url, { ...init, cache: "no-store" }) }).catch(e => {
              // No connection, or one lost while the answer was read; a time limit has its own translated text.
              if (e instanceof TypeError) die(t("{0} unreachable: {1}", new URL(cfg.apiUrl).host, (e.cause as { code?: string } | undefined)?.code ?? "?"), EXIT.API);
              if (e instanceof RequestTimeoutError) die(e.message, EXIT.API);
              throw e;
            }),
            cfg.apiUrl, positionals[1], playbook, market.builtinPin()).catch(e => {
            if (!(e instanceof draft.PlatformError)) throw e;
            if (e.status === 401) die(t("Not logged in. Run: braavo login"), EXIT.AUTH);
            die(e.message, e.status === 404 ? EXIT.NOT_FOUND : EXIT.API);
          });
          const built = draft.buildDraft(source, { name, version, description });
          const signed = signKey && publisher ? draft.signDraft(built, draft.readSigningKey(signKey), publisher, cfg.apiUrl) : undefined;
          const live = [skillsDir, ...draft.skillFolders(registry.config().projects)];
          const dir = draft.writeDraft(out, live, built, signed);
          // Never trusted: signDraft refuses the registry's keys, and a signature by any other key does not make the skill installable.
          emit(flags, { dir, name: built.name, version: built.version, sha256: built.sha256, permissions: built.permissions, signed: !!signed, trusted: false, platformStatement: source.platformCheck, reviewerSetUpAgents: source.reviewerSetUpAgents, jobCreatorUnknown: source.jobCreatorUnknown, notes: built.notes, provenance: source.provenance }, () => [
            t("Skill draft written to {0}. Nothing was installed.", dir),
            permissionLine(built.permissions),
            t("Reviewed by {0} on {1}.", source.provenance.review.reviewer, dateText(source.provenance.review.reviewedAt)),
            ...resultLines(source.provenance),
            ...statementLines(source),
            !signed ? t("Unsigned: no key was given.") : t("Signed with your key. This build does not trust that key, so the signature does not allow an install."),
            ...(built.omitted.length ? [t("Note: step settings not copied: {0}", built.omitted.join(", "))] : []),
            ...(built.masked ? [t("Note: text that looks like a secret was masked")] : []),
            t("Read SKILL.md.draft and provenance.json before you share them."),
          ].join("\n"));
          return;
        }
        if (action === "bundle") {
          // EK3-06: a whole package (agents, jobs, connections, skills) under one registry signature. Off by default.
          const signed = await import("./daemon/signed-bundle");
          if (!signed.signedBundlesEnabled()) die(t("Signed packages are switched off in this version."));
          const [, step, target] = positionals;
          const allowed = { export: ["requests", "out", "json"], verify: ["json"], apply: ["bindings", "yes", "approval", "json"] }[step ?? ""];
          if (!allowed || !target || positionals.length !== 3 || Object.keys(flags).some(k => !allowed.includes(k)) || (flags.json !== undefined && flags.json !== true) ||
              ["requests", "out", "bindings"].some(k => flags[k] !== undefined && !flag(flags, k)?.trim()) || (step === "export" && (!flag(flags, "requests") || !flag(flags, "out")))) {
            return usage("usage: braavo skills bundle export <company-id> --requests <file.json> --out <new-file> | verify <file> | apply <file> [--bindings <file.json>] --yes [--json]");
          }
          const onDisk = <T>(path: string, act: () => T): T => { try { return act(); } catch { return die(t("Cannot read or write this file: {0}", line(path))); } };
          await syncKey();
          market.assertMarketAvailable();
          const open = (value: unknown) => {
            try { return signed.openSignedBundle(value); } catch (e) {
              if (e instanceof market.MarketError) return die(e.message, EXIT.VERIFICATION_FAILED);
              throw e;
            }
          };
          const describe = (b: ReturnType<typeof open>) => [`${b.name}@${b.version}`,
            t("Signed by Braavolabs on {0}. The package is unchanged since then. The signature does not mean that anyone reviewed it.", dateText(b.issuedAt)), ...signed.requestLines(b.report), ...b.jobLines];
          if (step === "export") {
            requireAuth(cfg);
            const requests = onDisk(flag(flags, "requests")!, () => signed.readJsonFile(flag(flags, "requests")!));
            const bundle = open(await apiFetch(`/export/${encodeURIComponent(target)}/micro-app/signed`, { cfg, method: "POST", body: requests }));
            const out = flag(flags, "out")!;
            onDisk(out, () => signed.writeBundle(out, bundle.bundle));
            emit(flags, { file: out, name: bundle.name, version: bundle.version, issuedAt: bundle.issuedAt }, () => [...describe(bundle), t("Signed package written to {0}", line(out))].join("\n"));
            return;
          }
          const bundle = open(onDisk(target, () => signed.readJsonFile(target)));
          if (step === "verify") {
            emit(flags, { signature: "valid", name: bundle.name, version: bundle.version, issuedAt: bundle.issuedAt, scopes: bundle.report.scopes, jobs: bundle.jobs }, () => describe(bundle).join("\n"));
            return;
          }
          const file = flag(flags, "bindings");
          const { bindings, lines: given } = file ? onDisk(file, () => signed.readBindings(file)) : { bindings: [], lines: [] };
          // What it asks for and what it is given are shown before the question, also with --yes or --json.
          console.error([...describe(bundle), ...given].join("\n"));
          requireConfirmation(flags, t("create a draft company from this package"));
          requireAuth(cfg);
          const answer = await apiFetch("/export/micro-app/apply", { cfg, method: "POST", body: { ...bundle.bundle, confirm: true, bindings } });
          const lines = signed.appliedLines(answer);
          emit(flags, answer, () => lines.join("\n"));
          return;
        }
        // Registry commands stop here, before any network request, while the store is off or this build has no registry key.
        if (action === "store" && !(await import("./daemon/skill-catalog")).skillStoreEnabled()) die(t("The skill catalog is switched off in this version."));
        market.assertStoreOpen(action, skillsDir);
        if (market.REGISTRY_ACTIONS.includes(action)) await syncKey();
        market.gateSkillsAction(action);
        if (action === "store") {
          // EK3-03: the whole curated catalog, or the full chain of up to five named skills. Read only; installs nothing.
          const catalog = await import("./daemon/skill-catalog");
          const names = [...new Set(positionals.slice(1))];
          // `--verify name` would take the name as the value of the flag.
          if (typeof flags.verify === "string" || typeof flags.json === "string" || Object.keys(flags).some(k => !["verify", "json", "api", "allow-custom-host"].includes(k)) || names.length > 5) return usage("usage: braavo skills store [--verify] | store <name> [<name> ...] [--json]   (options come last)");
          const list = await pub("/skills/revocations") as import("./daemon/skill-market").RevocationList;
          const answer: unknown = await pub("/skills/catalog");
          let opened: ReturnType<typeof catalog.openCatalog>;
          try { opened = catalog.openCatalog(answer, learnRevocations(list)); } catch (e) {
            if (e instanceof market.MarketError) die(e.message, EXIT.VERIFICATION_FAILED);
            throw e; // e.g. a folder that cannot be written: not a bad signature
          }
          const { issuedAt, skills } = opened;
          const load = (s: { name: string; version: string }) => pub(`/skills/${encodeURIComponent(s.name)}/versions/${encodeURIComponent(s.version)}`) as Promise<import("./daemon/skill-market").RegistryPackage>;
          if (names.length) {
            const rows = names.map(name => skills.find(s => s.name === name) ?? die(t("Not in the catalog: {0}", name.replace(/[^\x20-\x7e]/g, "?")), EXIT.NOT_FOUND));
            const { sampleProvenance } = await import("./daemon/sample-provenance");
            const report = sampleProvenance(rows.map(({ license: _license, ...row }) => row), await Promise.all(rows.map(load)), list, market.registryKey());
            if (!report.ok) process.exitCode = EXIT.VERIFICATION_FAILED;
            emit(flags, report, () => report.ok ? report.samples.map(s => [
              `${s.name}@${s.version} · ${s.trust} · ${s.publisher}`, t("Source: {0}", `${s.sourceRepo}@${s.sourceRef}`),
              `sha256: ${s.bundleSha256}`, t("Signed by the registry on {0}; not revoked on {1}.", dateText(s.approvedAt), dateText(s.revocationListIssuedAt)),
            ].join("\n")).join("\n\n") : t("The signature or the source of these skills does not verify."));
            return;
          }
          // One package after the other: the registry counts each reading as a download, so this runs only when it is asked for.
          const checked: Array<import("./daemon/skill-catalog").CatalogSkill & { verified?: boolean | null }> = [];
          // A package that cannot be read (null) is not called bad, and it does not lose the answers for the others.
          for (const s of skills) checked.push(has(flags, "verify") ? { ...s, verified: await load(s).then(p => catalog.checkCatalogSkill(s, p, list), () => null) } : s);
          if (checked.some(s => s.verified === null)) process.exitCode = EXIT.API;
          if (checked.some(s => s.verified === false)) process.exitCode = EXIT.VERIFICATION_FAILED;
          emit(flags, { issuedAt, skills: checked }, () => [
            t("Skills in the catalog: {0}. The registry signed this list on {1}.", String(checked.length), dateText(issuedAt)),
            ...checked.map(s => [`${`${s.name}@${s.version}`.padEnd(32)} ${s.publisher} · ${s.license}`, `  ${t("Source: {0}", `${s.sourceRepo}@${s.sourceRef}`)}`,
              ...(s.verified === undefined ? [] : [`  ${s.verified === null ? t("Package signature: not checked, the package could not be read") : s.verified ? t("Package signature: valid") : t("Package signature: NOT VALID, do not use it")}`])].join("\n")),
          ].join("\n"));
          return;
        }
        if (action === "search") {
          const { skills } = await pub(`/skills?q=${encodeURIComponent(positionals.slice(1).join(" "))}`) as { skills: Array<{ name: string; trust: string; latest: string; downloads: number; description: string }> };
          emit(flags, skills, () => skills.length ? skills.map(s => `${line(`${s.name}@${s.latest}`).padEnd(32)} ${line(s.trust).padEnd(10)} ${line(s.description).slice(0, 90)}`).join("\n") : t("No community skills found."));
          return;
        }
        if (action === "info") {
          if (!positionals[1]) usage(skillsUsage);
          const info = await pub(`/skills/${encodeURIComponent(positionals[1])}`);
          emit(flags, info, () => [line(`${info.name} · ${info.trust} · ${info.publisher?.handle ?? "?"} · ${t("downloads: {0}", String(info.downloads))} · ${t("open reports: {0}", String(info.openReports))}`), line(info.description),
            line(`versions: ${info.versions.map((v: { version: string }) => v.version).join(", ")}`), line(`files: ${(info.latest?.files ?? []).map((f: { path: string }) => f.path).join(", ")}`), "", display(info.latest?.skillMd)].join("\n"));
          return;
        }
        if (action === "install") {
          const [name, version] = (positionals[1] ?? "").split("@");
          if (!name) usage(skillsUsage);
          const done = await installFromRegistry(name, version || undefined);
          emit(flags, done, () => t("Installed {0} in {1}. Give it to an agent: braavo company set <agent> --skills {2}", `${name}@${done.version}`, done.dir, name));
          return;
        }
        if (action === "recover") {
          const name = positionals[1];
          if (!name || positionals.length !== 2) usage(skillsUsage);
          const dir = await market.recoverInterrupted(skillsDir, name, freshRevocations,
            (skill, permissions) => confirmed(t("Restore {0} from an older backup? Confirm only if no installation is running.", skill), permissions),
            undefined, { cfg });
          emit(flags, { restored: name, dir }, () => t("Restored {0}. Run update again to check for upgrades.", name));
          return;
        }
        if (action === "update") {
          const pending = market.interruptedSkills(skillsDir, positionals[1]);
          const interrupted = [...pending.keys()];
          if (interrupted.length) {
            const commands = interrupted.map(name => `braavo skills recover ${name}`);
            const warning = t("Interrupted skill update. To recover: {0}", commands.join(", "));
            if (positionals[1]) throw new market.MarketError(warning);
            console.error(warning);
          }
          const locks = [...market.installed(skillsDir).values()].filter(l => !l.revoked && (!positionals[1] || l.name === positionals[1]));
          const updated: string[] = [];
          for (const lock of locks) {
            const info = await pub(`/skills/${encodeURIComponent(lock.name)}`);
            if (!info.latest || info.latest.version === lock.version) continue;
            const { readFileSync } = await import("node:fs");
            const before = readFileSync(`${skillsDir}/${lock.name}/SKILL.md`, "utf8");
            const done = await installFromRegistry(lock.name, info.latest.version, before);
            updated.push(`${lock.name}@${done.version}`);
          }
          emit(flags, interrupted.length ? { updated, interrupted } : { updated }, () =>
            updated.length ? t("Updated: {0}", updated.join(", ")) : interrupted.length ? "" : t("All community skills are up to date."));
          return;
        }
        if (action === "remove") {
          const name = positionals[1];
          if (!name || !market.installed(skillsDir).has(name)) die(t("No such skill: {0}", name ?? ""));
          if (!(await confirmed(t("Remove {0} and its files?", name!)))) die(t("Not removed."));
          const { rmSync } = await import("node:fs");
          rmSync(`${skillsDir}/${name}`, { recursive: true, force: true });
          emit(flags, { removed: name }, () => t("Removed {0}.", name!));
          return;
        }
        if (action === "report") {
          const name = positionals[1]; const reason = flag(flags, "reason");
          if (!name || !reason) usage(skillsUsage);
          const r = await apiFetch(`/skills/${encodeURIComponent(name!)}/report`, { cfg, method: "POST", body: { reason, severity: has(flags, "high") ? "HIGH" : "LOW", ...(flag(flags, "version") ? { version: flag(flags, "version") } : {}) } });
          emit(flags, r, () => t("Report sent. Thank you."));
          return;
        }
        if (action === "check") {
          // An unclear answer about the key must not hold back a revocation that the trusted key has signed.
          await syncKey().catch(e => console.error(lostReason(e) ?? (e instanceof ApiError ? refusalWords(e) : e instanceof Error ? e.message : String(e))));
          market.assertMarketAvailable();
          const list = await pub("/skills/revocations") as import("./daemon/skill-market").RevocationList;
          const entries = market.saveRevocations(skillsDir, list);
          const revoked = market.applyRevocations(skillsDir, entries);
          emit(flags, { revoked }, () => revoked.length ? t("Revoked and switched off: {0}", revoked.join(", ")) : t("No installed skill is revoked."));
          return;
        }
        if (action === "add-dir" || action === "rm-dir") {
          if (!positionals[1]) usage(skillsUsage);
          const cfg = action === "add-dir" ? registry.addProject(positionals[1]) : registry.removeProject(positionals[1]);
          emit(flags, cfg, () => t("Skill folders: {0}", cfg.projects.join(", ") || "—"));
          return;
        }
      } catch (error) {
        if (error instanceof SkillError || error instanceof market.MarketError) die(error.message);
        throw error;
      }
      usage(skillsUsage);
      return;
    }

    case "models": {
      if (positionals[0] === "pull") {
        // Pull a model into the local Ollama (POST /api/pull, streamed progress). Local only; no account.
        const name = positionals[1];
        if (!name || !/^[A-Za-z0-9._:/-]{1,200}$/.test(name)) usage("usage: braavo models pull <name> [--host <url>]");
        const pullHost = resolveOllamaHost(flag(flags, "host"));
        console.error(t("Pulling {0}…", name));
        let res: Response;
        try { res = await fetch(`${pullHost}/api/pull`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, stream: true }) }); }
        catch { die(t("{0} is not reachable or has no models", `Ollama (${pullHost})`)); }
        if (!res!.ok || !res!.body) die(`Ollama: ${res!.status}`);
        let buffer = ""; let last = ""; let failed: string | undefined;
        for await (const chunk of res!.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += Buffer.from(chunk).toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
            let ev: { status?: string; completed?: number; total?: number; error?: string };
            try { ev = JSON.parse(line); } catch { continue; }
            if (ev.error) failed = ev.error;
            const pct = ev.total ? ` ${Math.floor(((ev.completed ?? 0) / ev.total) * 100)}%` : "";
            const text = `${ev.status ?? ""}${pct}`;
            if (text && text !== last && process.stderr.isTTY) process.stderr.write(`\r\x1b[2K${text}`);
            last = text;
          }
        }
        if (process.stderr.isTTY) process.stderr.write("\n");
        if (failed) die(`Ollama: ${failed.slice(0, 200)}`);
        console.log(t("Pulled {0}", name));
        return;
      }
      const host = resolveOllamaHost(flag(flags, "host"));
      let ollamaReachable = true;
      let ollamaError: string | undefined;
      let ollamaModels: string[] = [];
      const digests = new Map<string, string>();
      try {
        ollamaModels = await listOllamaModels(host, { digests });
      } catch (e) {
        if (e instanceof OllamaUnreachableError) ollamaReachable = false;
        else if (e instanceof OllamaDiscoveryError) ollamaError = e.message;
        else throw e;
      }
      const check = has(flags, "check-local");
      if (check && ollamaModels.some(name => name.length > 200 || /[\s\p{Cc}\p{Cf}]/u.test(name))) {
        ollamaModels = [];
        ollamaError = t("Invalid response");
      }
      const fit = check ? await import("./forge/model-fit") : undefined;
      const tools = await fit?.toolSupport(host, ollamaModels);
      const toolCalls = new Map<string, "passed" | "failed">();
      for (const name of tools?.keys() ?? []) {
        const run = fit!.toolCallResult(name, digests.get(name));
        if (run) toolCalls.set(name, run);
      }
      if (tools && has(flags, "json")) {
        emit(flags, { ollamaReachable, ollamaError, verified: false,
          models: Array.from(tools, ([model, support]) => ({ model, tools: support, toolCallTest: toolCalls.get(model) })) }, () => "");
        return;
      }
      const store = makeKeyStore();
      const keyProviders = store.list().map((k) => k.provider);
      for (const line of renderModelsTable(ui, { ollamaHost: host, ollamaReachable, ollamaError, ollamaModels, tools, toolCalls, keyProviders })) {
        console.log(line);
      }
      return;
    }

    case "spawn": {
      // MOB-07 / SOH-04: manage runs started with `spawn --bridge` (local control socket, same user only).
      if (positionals[0] === "runs" || positionals[0] === "stop" || positionals[0] === "steer" || positionals[0] === "queue" || positionals[0] === "prune" || positionals[0] === "hook" || positionals[0] === "hook-report") {
        const { runSpawnRunsCommand } = await import("./forge/spawn-turns");
        const subArgs = language.argv.slice(language.argv.indexOf("spawn") + 1);
        process.exit(await runSpawnRunsCommand(subArgs, { out: (l) => console.log(l), err: (l) => console.error(l) }));
      }
      // --list: report installed-or-not (+ version) for each vendor. No token peeking.
      if (has(flags, "list") || positionals[0] === "list") {
        const statuses = SPAWN_VENDORS.map((v) => probeVendor(v));
        for (const line of renderSpawnList(ui, statuses)) console.log(line);
        return;
      }
      const vendor = positionals[0];
      if (!vendor || !isSpawnVendor(vendor)) {
        usage(`usage: braavo spawn <${SPAWN_VENDORS.join("|")}> [...args]  |  braavo spawn --list  |  braavo spawn runs|stop|steer|queue|prune|hook`);
      }
      // Everything after the vendor is passed VERBATIM to the child (arg array —
      // no shell, no injection). --dir/--quiet/--bridge carve out their own
      // meaning and are not forwarded to the vendor; every other token is.
      const passthrough: string[] = [];
      let cwd: string | undefined;
      let quiet = false;
      let bridged = false;
      const rest = language.argv;
      const vIdx = rest.indexOf(vendor);
      for (let i = vIdx + 1; i < rest.length; i++) {
        const a = rest[i];
        if (a === "--dir") {
          cwd = rest[++i];
        } else if (a === "--quiet") {
          quiet = true;
        } else if (a === "--bridge") {
          bridged = true;
        } else {
          passthrough.push(a);
        }
      }
      // MAL-10: subscription sign-in only where the provider's official terms permit it.
      const subscription = subscriptionGate(spawnSurface(vendor, bridged), process.env);
      if (!subscription.ok) {
        console.error(errorUi.fail(subscription.message));
        process.exit(EXIT.AUTH);
      }
      // MAL-10: the own key must be the login codex uses, so the API login is forced at the start.
      if (vendor === "codex" && overridesLoginMethod(passthrough)) die(t("codex is not started: Braavolabs sets the login method of this program, so forced_login_method cannot be set in its arguments."), EXIT.USAGE);
      const binPath = findBinary(vendor);
      if (!binPath) {
        for (const line of spawnFallbackLines(errorUi, vendor, bridged)) console.error(line);
        process.exit(1);
      }
      const personHomes = personCodexHomes();
      if (vendor === "codex") {
        // The forced API login makes codex delete a saved ChatGPT login of its home: the person's own codex home is
        // never used. The program gets its own private home and the key (CODEX_API_KEY) in the environment only.
        const key = codexOwnKey(process.env);
        if (!key) die(t("No own API key is set for codex (set OPENAI_API_KEY or CODEX_API_KEY)."), EXIT.AUTH);
        const own = prepareCodexHome(CODEX_OWN_HOME, personHomes);
        if (own.problem !== undefined) die(own.problem);
        Object.assign(process.env, codexHomeEnv(own.home), { CODEX_API_KEY: key });
        passthrough.unshift(...forcedLoginArgs(vendor));
        if (!quiet) console.error(errorUi.dim(t("codex starts with your own API key in a Braavolabs settings folder; your own codex settings and saved login do not apply here and are not touched.")));
        if (!quiet) console.error(errorUi.dim(t("The interactive screen may ask for the key once. codex then keeps it in a Braavolabs settings folder and goes on using it, even after you change the key in your environment. To use a new key, delete the file {0} before the start.", CODEX_KEPT_KEY)));
      }
      // Once more right before each start: the folder may have been replaced since the first look.
      const lastLook = () => {
        const problem = vendor === "codex" ? codexHomeProblem(CODEX_OWN_HOME, personHomes) : undefined;
        if (problem !== undefined) die(problem);
      };
      if (!quiet) console.error(spawnRiskLine(errorUi, vendor));

      if (bridged) {
        // OPT-IN companion-relay mode (Companion channel Dilim 2b — see
        // spawn.ts's spawnVendorBridged doc comment). Needs the same bearer
        // token every other authed command needs, to register the session
        // with the relay; the default (bridge-less) spawn above needs no
        // auth at all, since it never talks to braavolabs's own API.
        requireAuth(cfg);
        const childRef = makeChildRef();
        const { RunTurns } = await import("./forge/spawn-turns");
        const turns = new RunTurns({ program: vendor });
        // MOB-07 relay v2, OFF by default: turn events, command receipts, turn-targeted steer, driven codex app-server.
        const receipts = process.env.BRAAVO_RELAY_RECEIPTS === "1";
        const handlers =makeSpawnBridgeHandlers(childRef, undefined, text => { void bridge.emitAudit(text.slice(0, 4000)).catch(() => undefined); },
          { nameHalfDone: receipts }, process.env.BRAAVO_STEER_FEEDBACK === "1" ? () => bridge.getSessionId() : undefined, turns);
        // zod + the relay contract load only on this opt-in path (and `daemon run --relay`).
        const { createRelayTransport } = await import("./forge/relay-transport");
        const { RelayBridge } = await import("./forge/relay-bridge");
        // ONY-15, OFF: with BRAAVO_SEALED_RELAY=1 the session is sealed or it is not started.
        const { sealedRelayEnabled, sealTransport } = await import("./forge/relay-sealed-transport");
        const sealed = sealedRelayEnabled();
        const plain = createRelayTransport({ cfg, receipts, sealed });
        const transport = sealed ? sealTransport(plain, { ...await import("./forge/relay-sealed-setup")
          .then(m => m.openSealedRelay(cfg, CONFIG_DIR, line => console.error(line)))
          .catch((error: Error) => die(error.message)), receipts }) : plain;
        const bridge = new RelayBridge(transport, handlers, { receipts, onOutputDropped: () => ui.warn(t("Companion output omitted: relay is slower than the local program. Local output is unchanged.")) });
        lastLook();
        try {
          const code = await spawnVendorBridged(binPath, passthrough, { cwd, bridge, childRef, label: vendor, turns, receipts });
          process.exit(code); // own the child's exit code verbatim
        } catch {
          for (const line of spawnFallbackLines(errorUi, vendor, true)) console.error(line);
          process.exit(1);
        }
        return;
      }

      lastLook();
      try {
        const code = await spawnVendor(binPath, passthrough, { cwd });
        process.exit(code); // own the child's exit code verbatim
      } catch {
        // Spawn itself failed (binary vanished / not executable) → graceful fallback.
        for (const line of spawnFallbackLines(errorUi, vendor)) console.error(line);
        process.exit(1);
      }
      return;
    }

    case "fix": {
      const testCmd = flag(flags, "cmd");
      if (!testCmd) {
        usage('usage: braavo fix --cmd "<test-command>" [--via local|direct|ask] [--provider <p>] [--repo]');
      }
      const repoBlock = resolveRepoBlock(flags.repo !== undefined, die, ui);
      const via = flag(flags, "via") ?? "ask";
      // Resolve the backend that turns a failure payload into a suggestion.
      // Only ever invoked when the command FAILS (cost honesty lives in runFix).
      let ask: AskFn;
      if (via === "local") {
        const host = resolveOllamaHost(flag(flags, "host"));
        ask = async (p) => {
          const model = await resolveOllamaModel(host, flag(flags, "model"));
          return (await ollamaChat(host, model, p)).content;
        };
      } else if (via === "direct") {
        const provider = keyName(flag(flags, "provider") ?? "");
        if (!provider || !isDirectProvider(provider)) {
          usage(t("--via direct needs --provider <{0}>", DIRECT_PROVIDERS.join("|")));
        }
        const store = makeKeyStore();
        const apiKey = store.get(provider);
        if (!apiKey) die(t("no key — braavo keys add {0}", provider));
        const model = flag(flags, "model") ?? DIRECT_DEFAULT_MODEL[provider];
        ask = async (p) => (await directChat(provider, apiKey, model, p)).content;
      } else if (via === "ask") {
        // Cost-honesty: defer the auth requirement into the ask closure, which
        // runFix only invokes when the command is RED. A green (exit-0) command
        // spends nothing and must not demand a login (finding C-CLI-2).
        ask = async (p) => {
          requireAuth(cfg);
          return String((await cascade(cfg, { prompt: p }))?.answer ?? "");
        };
      } else {
        usage(t("Unknown --via {0}. Use: local | direct | ask", via));
      }

      const spin = ui.spinner(t("running: {0}", testCmd));
      try {
        const outcome = await runFix(testCmd, { run: defaultRunCmd, ask, repoBlock });
        spin.stop();
        for (const line of renderFixLines(ui, outcome)) console.log(line);
        if (!outcome.green) process.exitCode = outcome.code;
      } catch (e) {
        spin.stop();
        if (e instanceof DirectApiError) die(`${e.provider} ${e.status}: ${e.message}`);
        if (e instanceof OllamaUnreachableError) die(e.message);
        for (const line of renderStoppedAnswer(ui, e)) console.log(line);
        throw e;
      }
      return;
    }

    case "mcp": {
      const sub = positionals[0];
      switch (sub) {
        case "add": {
          // Parse from raw argv — the "--" separator is deliberately handled here
          // (parseArgs treats "--" as a flag), so the server command is verbatim.
          const afterAdd = language.argv.slice(2); // tokens after "mcp add"
          const parsed = parseMcpAdd(afterAdd);
          if ("error" in parsed) usage(parsed.error);
          const next = addMcpServer(loadMcpConfig(), parsed.name, parsed.command, parsed.args, parsed.env);
          saveMcpConfig(next);
          ui.ok(`${t("Added MCP server {0}", parsed.name)} → ${parsed.command} ${parsed.args.join(" ")}`.trim());
          return;
        }
        case "list": {
          for (const line of renderMcpList(ui, loadMcpConfig())) console.log(line);
          return;
        }
        case "rm": {
          const name = positionals[1];
          if (!name) usage("usage: braavo mcp rm <name>");
          const conf = loadMcpConfig();
          if (!conf[name]) die(t("No such MCP server: {0}", name));
          saveMcpConfig(removeMcpServer(conf, name));
          ui.ok(t("Removed MCP server {0}.", name));
          return;
        }
        case "serve": {
          // Plan 5.2: this computer's company as an MCP server (stdio) for Claude Code, Codex, Cursor.
          // stdout carries JSON-RPC only; the daemon is looked up per call, so it may start later.
          const { serveMcp } = await import("./forge/mcp-server");
          const { DaemonClient, daemonFetch } = await import("./forge/daemon-client");
          const { computerGate } = await import("./forge/computer-gate");
          const paths = daemonPaths();
          const version = (require("../package.json") as { version: string }).version;
          await serveMcp(process.stdin, process.stdout, {
            version,
            computer: computerGate(process.env),
            daemon: () => {
              const live = runningDaemon(paths);
              if (!live) throw new Error("The Braavolabs daemon is not running. Start it: braavo daemon start");
              // The header labels memory edits made through MCP (provenance, not access control).
              const tagged: typeof fetch = (input, init) => daemonFetch(input, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), "X-Braavo-Client": "mcp" } });
              return new DaemonClient({ port: live.port, token: ensureToken(paths) }, tagged);
            },
          });
          return;
        }
        case "tools": {
          const name = positionals[1];
          if (!name) usage("usage: braavo mcp tools <name>");
          const def = loadMcpConfig()[name];
          if (!def) die(`${t("No such MCP server: {0}", name)}  (braavo mcp add ${name} -- <command>)`);
          const timeoutMs = flag(flags, "timeout") ? Number(flag(flags, "timeout")) : undefined;
          const spin = ui.spinner(t("{0}: initializing…", name));
          try {
            const tools = await listServerTools(def, defaultMcpSpawn, {
              timeoutMs,
            });
            spin.stop();
            for (const line of renderMcpTools(ui, name, tools)) console.log(line);
          } catch (e) {
            spin.stop();
            die(mcpFailure(e, false, name, def));
          }
          return;
        }
        case "call": {
          const name = positionals[1];
          const tool = positionals[2];
          if (!name || !tool) usage("usage: braavo mcp call <name> <tool> [--json '<args>'] [--timeout <ms>]");
          const def = loadMcpConfig()[name];
          if (!def) die(t("No such MCP server: {0}", name));
          let toolArgs: Record<string, unknown> = {};
          const jsonFlag = flag(flags, "json");
          if (jsonFlag) {
            try {
              toolArgs = JSON.parse(jsonFlag);
            } catch {
              usage(t("Invalid --json argument."));
            }
          }
          const timeoutMs = flag(flags, "timeout") ? Number(flag(flags, "timeout")) : undefined;
          const spin = ui.spinner(t("{0}: calling {1}…", name, tool));
          try {
            const result = await callServerTool(def, tool, toolArgs, defaultMcpSpawn, {
              timeoutMs,
            });
            spin.stop();
            for (const line of renderMcpCallResult(ui, result)) console.log(line);
            if (result.isError) {
              process.exitCode = 1;
              // A server that starts without its key often says so only here.
              if (!mcpEnvNames(def).length) console.error(ui.dim(mcpEnvHint()));
            }
          } catch (e) {
            spin.stop();
            die(mcpFailure(e, true, name, def));
          }
          return;
        }
        default:
          usage("usage: braavo mcp add <name> [--env <VARIABLE>]... -- <command> [args...] | list | rm <name> | tools <name> | call <name> <tool> [--json '<args>']");
      }
      return;
    }

    case "github": {
      // Plan 5.4: sign in with the Braavolabs GitHub App (OAuth device flow) for repository
      // triggers. The token stays in the OS keychain; nothing goes to a Braavolabs server.
      const gh = await import("./daemon/github");
      const keys = makeKeyStore();
      const ghFetch = fetch as unknown as import("./daemon/github").FetchLike;
      const save = (auth: import("./daemon/github").GithubAuth) => keys.add(gh.GITHUB_TOKEN_KEY, JSON.stringify(auth));
      const sub = positionals[0] ?? "status";
      if (sub === "login") {
        const clientId = gh.githubClientId();
        const code = await gh.startDeviceFlow(clientId, ghFetch).catch((error: Error) => die(error.message));
        ui.info(t("Open {0} and enter the code: {1}", code.verification_uri, code.user_code));
        const auth = await gh.finishDeviceFlow(clientId, code, ghFetch).catch((error: Error) => die(error.message));
        auth.login = await gh.whoAmI(auth.access, ghFetch);
        save(auth);
        if (!keys.secure) ui.warn(t("Stored in ~/.braavo/keys.json (chmod 600) — no OS keychain on this platform."));
        emit(flags, { signedIn: true, login: auth.login ?? null }, () => t("Signed in to GitHub as {0}", auth.login ?? "?"));
        return;
      }
      if (sub === "logout") {
        try { keys.remove(gh.GITHUB_TOKEN_KEY); } catch { /* already gone */ }
        emit(flags, { signedIn: false }, () => t("Signed out of GitHub."));
        return;
      }
      if (sub === "status") {
        const token = await gh.currentToken(() => keys.get(gh.GITHUB_TOKEN_KEY), save, gh.githubClientId(), ghFetch);
        const login = token ? await gh.whoAmI(token, ghFetch) : undefined;
        emit(flags, { signedIn: !!login, login: login ?? null }, () => (login ? t("Signed in to GitHub as {0}", login) : t("Not signed in to GitHub. Run: braavo github login")));
        return;
      }
      usage("usage: braavo github login | logout | status");
    }
    case "slack": {
      // Plan 5.4: the user's own Slack app (Socket Mode). Both tokens go to the OS keychain;
      // they are read from a hidden prompt or the environment, never from flags (shell history).
      const sl = await import("./daemon/slack");
      const keys = makeKeyStore();
      const slFetch = fetch as unknown as import("./daemon/github").FetchLike;
      const sub = positionals[0] ?? "status";
      if (sub === "connect") {
        const bot = (process.env.BRAAVO_SLACK_BOT_TOKEN ?? (await promptHidden(t("Slack bot token (xoxb-…): ")))).trim();
        const app = (process.env.BRAAVO_SLACK_APP_TOKEN ?? (await promptHidden(t("Slack app token (xapp-…): ")))).trim();
        if (!bot.startsWith("xoxb-") || !app.startsWith("xapp-")) usage("usage: braavo slack connect  (bot token xoxb-…, app-level token xapp-… with connections:write)");
        const who = await sl.slackAuthTest(bot, slFetch).catch((error: Error) => die(error.message));
        keys.add(sl.SLACK_BOT_KEY, bot);
        keys.add(sl.SLACK_APP_KEY, app);
        if (!keys.secure) ui.warn(t("Stored in ~/.braavo/keys.json (chmod 600) — no OS keychain on this platform."));
        emit(flags, { connected: true, team: who.team, bot: who.user }, () => t("Connected to Slack: {0}", `${who.team} · @${who.user}`));
        return;
      }
      if (sub === "disconnect") {
        for (const k of [sl.SLACK_BOT_KEY, sl.SLACK_APP_KEY]) try { keys.remove(k); } catch { /* already gone */ }
        emit(flags, { connected: false }, () => t("Disconnected from Slack."));
        return;
      }
      if (sub === "status") {
        const bot = keys.get(sl.SLACK_BOT_KEY);
        const who = bot ? await sl.slackAuthTest(bot, slFetch).catch(() => undefined) : undefined;
        emit(flags, { connected: !!who, team: who?.team ?? null, bot: who?.user ?? null }, () => (who ? t("Connected to Slack: {0}", `${who.team} · @${who.user}`) : t("Not connected to Slack. Run: braavo slack connect")));
        return;
      }
      usage("usage: braavo slack connect | disconnect | status");
    }
    case "keys": {
      if (positionals[0] === "fallback") {
        requireAuth(cfg);
        if (![1, 3].includes(positionals.length)) usage("braavo keys fallback [PROVIDER <rank|off> --yes]");
        const { parseRank, preferences } = await import("./forge/fallback-preferences");
        const edit = positionals.length === 3 ? parseRank(positionals[1]!, positionals[2]!) : undefined;
        const tr = getLocale() === "tr";
        if (edit) requireConfirmation(flags, tr ? "sunucu yedek sırasını değiştir" : "change server backup rank");
        const providers = await preferences({ cfg }, edit);
        emit(flags, { providers }, () => [
          tr ? "Sunucu · Kota bittiğinde küçük sıra önce denenir. Ücret doğabilir." :
            "Server · On exhaustion, lower ranks run first. Backups may incur charges.",
          ...providers.map(r => r.provider + " · " +
            (r.isDefault ? (tr ? "varsayılan" : "default") : r.fallbackOrder ?? (tr ? "kapalı" : "off"))),
        ].join("\n"));
        return;
      }
      const sub = positionals[0];
      const store = makeKeyStore();
      switch (sub) {
        case "add": {
          const provider = keyName(positionals[1] ?? "");
          if (!provider) usage("usage: braavo keys add <provider> [--key <secret>]");
          const secret = flag(flags, "key") ?? process.env.BRAAVO_KEY ?? (await promptHidden(t("{0} key: ", provider)));
          if (!secret) usage(t("No key provided."));
          store.add(provider, secret);
          if (!store.secure) {
            ui.warn(t("Stored in ~/.braavo/keys.json (chmod 600) — no OS keychain on this platform."));
          }
          // Show only a masked fingerprint; never echo the key.
          const shown = store.list().find((k) => k.provider === provider);
          ui.ok(t("Stored {0} key {1}", provider, shown?.masked ?? "").trim());
          return;
        }
        case "list": {
          const entries = store.list();
          if (!entries.length) {
            ui.info(t("No keys stored."));
            return;
          }
          for (const e of entries) console.log(`${ui.primary(e.provider.padEnd(12))} ${ui.steel(e.masked)}`);
          if (!store.secure) ui.warn(t("Keys are in a plaintext file (chmod 600) — no OS keychain on this platform."));
          return;
        }
        case "rm": {
          const provider = keyName(positionals[1] ?? "");
          if (!provider) usage("usage: braavo keys rm <provider>");
          store.remove(provider);
          ui.ok(t("Removed {0} key.", provider));
          return;
        }
        default:
          usage("usage: braavo keys add <provider> | list | rm <provider>");
      }
      return;
    }

    // ── pipelines (control the same surface the web/mobile use) ────────────────
    case "whoami": {
      requireAuth(cfg);
      const d = await apiFetch("/users/me", { cfg });
      emit(flags, { email: d.email, role: d.role, organization: d.tenant ?? null }, () => `${d.email}  ·  ${d.tenant?.name ?? "?"} (${d.tenant?.plan ?? "?"})`);
      return;
    }

    case "runs": {
      requireAuth(cfg);
      const d = await apiFetch("/dashboard/runs?limit=20", { cfg });
      const runs: any[] = d.runs ?? [];
      if (!runs.length) {
        console.log(t("No runs yet."));
        return;
      }
      const { rowPlace } = await import("./forge/run-place");
      const { plain } = await import("./forge/company-tui");
      const read = (id: string) => apiFetch(`/runs/${encodeURIComponent(id)}`, { cfg, timeoutMs: 10_000 });
      const listed = await withListReasons(runs, read);
      const paused = await pauseReasons(listed, read);
      for (const r of listed) {
        const why = runReason(r) ?? paused.get(r);
        console.log(`${statusText(plain(r.status)).padEnd(10)}  ${plain(r.id)}  ${plain(r.pipelineId)}${r.createdAt ? `  ${dateText(r.createdAt)}` : ""}${rowPlace(r)}`);
        if (why) console.log(wrapWords(indent(why), screenWidth(process.stdout)));
      }
      return;
    }

    case "run": {
      requireAuth(cfg);
      const id = positionals[0];
      if (!id) usage("usage: braavo run <pipelineId> --yes [--input <json|@file>] [--budget <usd>] [--approve-cost <limit|unknown>] [--json]");
      const input = flags.input === undefined ? {} : runInput(flags.input);
      requireConfirmation(flags, t("start run for pipeline {0}", id));
      // MAL-02 (flag OFF): show the cost offer and send the exact approval with the start.
      let costConsent: CostConsent | undefined;
      const wrapped = (text: string) => wrapWords(text, screenWidth(process.stderr, 2));
      if (!runCostConsentEnabled() && flags["approve-cost"] !== undefined) {
        usage(wrapped(t("{0} needs {1}; nothing was started.", "--approve-cost", "BRAAVO_RUN_COST_CONSENT=1")));
      }
      // A bare, repeated or `--budget=5` flag must not read as "no budget".
      const budgetFlags = process.argv.filter(a => a === "--budget" || a.startsWith("--budget=")).length;
      if (budgetFlags && !runCostConsentEnabled()) usage(wrapped(t("--budget needs BRAAVO_RUN_COST_CONSENT=1; nothing was started.")));
      const budget = budgetFlags === 1 ? parseRunBudget(flag(flags, "budget") ?? "") : null;
      if (budgetFlags && !budget) usage(wrapped(t("--budget needs one positive USD amount with at most 6 decimal places, for example 2.50; nothing was started.")));
      const limits = budget ? { budget } : {};
      if (runCostConsentEnabled()) {
        costConsent = await obtainCostConsent({
          pipelineId: id,
          approveFlag: flags["approve-cost"],
          // Asked before the yes: whatever happens here, no run was started.
          fetchQuote: () => apiFetch(`/pipelines/${encodeURIComponent(id)}/cost-quote`, { method: "POST", body: limits, cfg })
            .catch(err => { throw withOutcome(err, t("The run was not started."), lostReason(err) ?? undefined); }),
          width: screenWidth(flags.json ? process.stderr : process.stdout),
          askWidth: screenWidth(process.stderr),
          print: line => (flags.json ? console.error(line) : console.log(line)),
          ask: process.stdin.isTTY && process.stderr.isTTY ? async q => {
            const { askLine } = await import("./forge/owner-prompt");
            return askLine(q, () => new CommandInterruptedError(t("The run was not started.")));
          } : undefined,
        });
      }
      const d = await interruptible(() => t("Stopped waiting for the answer."), signal => apiFetch(`/pipelines/${encodeURIComponent(id)}/run`, {
        method: "POST", body: { input, ...limits, ...(costConsent ? { costConsent } : {}) }, cfg, signal, paid: true,
      })).catch(err => { withRunOutcome(err); throw costConsent ? explainStartRefusal(err) : err; });
      if (typeof d?.id !== "string" || !d.id.trim()) {
        throw withRunOutcome(new ApiError(502, t("Invalid run response; inspect recent runs before retrying.")));
      }
      if (flags.json) emit(flags, d, () => "");
      else ui.ok(t("Run started: {0}", d.id));
      // SOH-06 (flag OFF): asked at once, before an agent of the run wants to keep something. `--yes` never answers it.
      if (memoryAskOn() && !flags.json && process.stdin.isTTY && process.stdout.isTTY) await memoryQuestion(cfg, d.id, { companyId: d.workspaceId });
      return;
    }

    case "run-memory": {
      // SOH-06: OFF unless BRAAVO_MEMORY_ASK=1; otherwise an unknown command.
      if (!memoryAskOn()) { console.log(HELP(ui)); process.exit(EXIT.USAGE); }
      if (positionals.length !== 1 || Object.keys(flags).some(f => f !== "api" && f !== "allow-custom-host") || !/^[A-Za-z0-9_-]+$/.test(positionals[0])) usage(`usage: ${RUN_MEMORY_SYNTAX}`);
      requireAuth(cfg);
      if (!process.stdin.isTTY || !process.stdout.isTTY) die(t("This view needs an interactive terminal."), EXIT.CONFIRMATION_REQUIRED);
      await memoryQuestion(cfg, positionals[0]);
      return;
    }

    case "run-chat": {
      requireAuth(cfg);
      if (positionals.length !== 1 || flags.json || !/^[A-Za-z0-9_-]+$/.test(positionals[0])) usage("usage: braavo run-chat <runId>");
      const { runChatCommand } = await import("./forge/run-chat-command");
      await runChatCommand(cfg, positionals[0]);
      return;
    }

    case "steer": {
      requireAuth(cfg);
      const id = positionals[0];
      const message = positionals.slice(1).join(" ");
      if (!id || !message) usage("usage: braavo steer <runId> <message...>");
      requireConfirmation(flags, t("steer run {0}", id));
      await apiFetch(`/runs/${id}/steer`, { method: "POST", body: { content: message }, cfg });
      ui.ok(t("Steering sent — the agent picks it up on its next turn."));
      return;
    }

    case "handoffs": {
      requireAuth(cfg);
      const openOnly = has(flags, "open");
      const path = openOnly ? "/handoffs?status=OPEN" : "/handoffs";
      const d = await apiFetch(path, { cfg });
      const list: any[] = d.handoffs ?? [];
      if (!list.length) {
        console.log(t(openOnly ? "No open handoffs." : "No handoffs yet."));
        return;
      }
      for (const h of list) {
        const to = h.toProvider ? `→${h.toProvider}` : "";
        console.log(
          `${statusText(h.status).padEnd(9)}  ${h.id}  run=${h.runId}  from=${h.fromProvider ?? "?"}${to}  ${h.reason ?? ""}`,
        );
      }
      return;
    }

    case "handoff": {
      requireAuth(cfg);
      const id = positionals[0];
      if (!id) usage("usage: braavo handoff <runId> [--reason <text>]");
      requireConfirmation(flags, t("open handoff for run {0}", id));
      const body: Record<string, unknown> = {};
      const reason = flag(flags, "reason");
      if (reason) body.reason = reason;
      const d = await apiFetch(`/runs/${id}/handoff`, { method: "POST", body, cfg });
      ui.ok(`${t("Handoff opened")}: ${d.handoffId}  (${statusText(d.status)})`);
      if (d.checkpointPending) {
        console.log(`  ${t("Checkpoint is freezing at the next turn boundary — then run: {0}", `braavo continue ${id} --provider <P>`)}`);
      } else {
        console.log(`  ${t("Ready to claim. Run: {0}", `braavo continue ${id} --provider <P>`)}`);
      }
      return;
    }

    case "continue": {
      requireAuth(cfg);
      const id = positionals[0];
      const provider = flag(flags, "provider");
      if (!id || !provider) usage("usage: braavo continue <runId> --provider <P> [--model <m>] [--base-url <u>]");
      requireConfirmation(flags, t("continue run {0} with provider {1}", id, provider));
      const body: Record<string, unknown> = { provider };
      const model = flag(flags, "model");
      if (model) body.model = model;
      const baseUrl = flag(flags, "base-url");
      if (baseUrl) body.baseUrl = baseUrl;

      // The takeover checkpoint may still be freezing on the live loop's next
      // turn boundary — the API answers 409 CHECKPOINT_PENDING until it lands.
      // Retry a few times with a short pause before giving up.
      const MAX_ATTEMPTS = 5;
      for (let attempt = 1; ; attempt++) {
        const r = await apiFetch(`/runs/${id}/continue`, { method: "POST", body, cfg, raw: true });
        if (r.status >= 200 && r.status < 300) {
          if (r.body?.success !== true || ["handoffId", "toProvider", "toModel", "status"].some(key =>
            typeof r.body?.[key] !== "string" || !r.body[key].trim())) {
            throw new ApiError(502, t("Invalid handoff response; inspect the run before retrying."));
          }
          ui.ok(`${t("Handoff claimed")}: ${r.body.handoffId}  →  ${r.body.toProvider}/${r.body.toModel}  (${statusText(r.body.status)})`);
          return;
        }
        // Current servers expose this legacy message without a machine code.
        // Other conflicts must not trigger repeated mutations or report freezing.
        const pending = r.body?.code === "CHECKPOINT_PENDING" || r.body?.error ===
          "Checkpoint not frozen yet — the live loop hasn't reached a turn boundary. Retry shortly.";
        if (r.status === 409 && pending && attempt < MAX_ATTEMPTS) {
          console.log(`  ${t("Checkpoint still freezing (attempt {0}/{1}) — retrying in 2s…", numberText(attempt), numberText(MAX_ATTEMPTS))}`);
          await sleep(2000);
          continue;
        }
        throw serverError(r.status, r.body, r.statusText);
      }
    }

    case "connections": {
      requireAuth(cfg);
      const d = await apiFetch("/external-connections", { cfg });
      const list: any[] = Array.isArray(d) ? d : [];
      if (!list.length) {
        console.log(t("No connections."));
        return;
      }
      for (const c of list) {
        console.log(`${statusText(c.status).padEnd(8)}  ${String(c.platform ?? "").padEnd(7)}  ${c.label}  ${c.baseUrl}`);
      }
      return;
    }

    // ── roadmap §5.2 contract commands (BR-P1-002) ────────────────────────
    //
    // Every mutating command here goes through requireConfirmation, so the
    // default in a non-TTY (i.e. every CI job) is to refuse rather than act.

    case "doctor": {
      // Local health only — deliberately does NOT require auth, because the
      // most common reason to run doctor is that auth is what's broken.
      const checks = await runDoctor(cfg);
      const failed = checks.filter((c) => c.status === "fail");
      emit(flags, { checks, ok: failed.length === 0 }, () =>
        checks
          .map((c) => { const human = humanDoctorCheck(c); return `${c.status === "ok" ? "✓" : c.status === "warn" ? "!" : "✗"} ${human.name.padEnd(22)} ${human.detail}`; })
          .join("\n"),
      );
      if (failed.length) process.exitCode = EXIT.GENERAL;
      return;
    }

    case "init": {
      const api = flag(flags, "api") ?? cfg.apiUrl;
      const c: Config = { ...cfg, apiUrl: api };
      saveConfig(c);
      emit(flags, { apiUrl: c.apiUrl, configPath: CONFIG_PATH }, () =>
        t("Initialised. API {0}\nConfig {1}\nNext: braavo login", c.apiUrl, CONFIG_PATH),
      );
      return;
    }

    case "watch": {
      requireAuth(cfg);
      const id = positionals[0];
      if (!id) usage("usage: braavo watch <runId> [--json]");
      const terminal = new Set(["COMPLETED", "FAILED", "STOPPED", "CANCELLED"]);
      let toldPause: string | null = null; // said once, not on every look
      const result = await interruptible(
        () => t("Stopped watching {0}. The run may still be running; stop explicitly: {1}", id, `braavo stop ${id} --yes`),
        signal => pollRun(cfg, id, {
          signal,
          onTick: status => { if (!flags.json && !terminal.has(status)) console.log(`${statusText(status)}  ${id}`); },
          onResult: run => {
            if (flags.json) return;
            const pause = pauseReason(run);
            if (pause && pause !== toldPause) console.log(wrapWords(indent(pause), screenWidth(process.stdout)));
            toldPause = pause;
          },
        }),
      );
      const why = runReason(result);
      emit(flags, { id, status: result.status, terminal: true, ...(result.errorReason === undefined ? {} : { errorReason: result.errorReason }) },
        () => `${statusText(result.status)}  ${id}${why ? `\n${wrapWords(indent(why), screenWidth(process.stdout))}` : ""}` + observationText(result, id));
      if (result.status !== "COMPLETED") process.exitCode = EXIT.GENERAL;
      return;
    }

    case "monitor": {
      // Model-free page monitor (AI-company preflight prototype). Local only:
      // no account, no server round-trip; --summarize asks a local Ollama model.
      const store = makeMonitorStore();
      const sub = positionals[0];
      const outcomeText = (kind: string) => kind === "first" ? t("first snapshot saved") : kind === "changed" ? t("changed") : kind === "no-change" ? t("no change") : kind === "failed" ? t("check failed") : kind;
      switch (sub) {
        case "add": {
          const raw = positionals[1];
          if (!raw) usage("usage: braavo monitor add <url> [--every 6h] [--notify price,plans,promo,release,text] [--label <text>]");
          let url: string;
          try { url = assertMonitorUrl(raw); } catch (e) { usage((e as Error).message); }
          const everyMinutes = parseEvery(flag(flags, "every"));
          if (everyMinutes === undefined) usage(t("--every must look like 30m, 6h or 1d (minimum 15m)."));
          // --price is kept as a shorthand for --notify price.
          const notify = parseNotify(flags.price === true && flag(flags, "notify") === undefined ? "price" : flag(flags, "notify"));
          if (!notify) usage(t("--notify takes a comma list of: price, plans, promo, release, text."));
          const defs = store.list();
          const def: MonitorDef = { id: newMonitorId(url, defs), url, label: flag(flags, "label"), notify, everyMinutes, createdAt: new Date().toISOString() };
          store.save([...defs, def]);
          if (flags.json) emit(flags, def, () => "");
          else ui.ok(`${t("Added monitor {0} · every {1}", def.id, everyText(def.everyMinutes))} · ${notify.join(",")}`);
          return;
        }
        case "list": {
          const defs = store.list();
          emit(flags, defs.map(def => ({ ...def, lastCheck: store.readState(def.id).state ?? null })), () => {
            if (!defs.length) return t("No monitors. Add one: braavo monitor add <url>");
            return defs.map(def => {
              const state = store.readState(def.id).state;
              return `${ui.bold(def.id)}  ${notifyOf(def).join(",")}  ${everyText(def.everyMinutes)}  ${def.url}${state ? ui.dim(`  ${dateText(state.checkedAt)}`) : ""}`;
            }).join("\n");
          });
          return;
        }
        case "rm": {
          const id = positionals[1];
          if (!id) usage("usage: braavo monitor rm <id>");
          const defs = store.list();
          if (!defs.some(def => def.id === id)) die(t("No such monitor: {0}", id));
          store.save(defs.filter(def => def.id !== id));
          store.remove(id);
          ui.ok(t("Removed monitor {0}.", id));
          return;
        }
        case "log": {
          const id = positionals[1];
          if (!id) usage("usage: braavo monitor log <id>");
          if (!store.list().some(def => def.id === id)) die(t("No such monitor: {0}", id));
          const entries = store.readLedger(id).slice(-50);
          emit(flags, entries, () => entries.map(entry => `${dateText(entry.at)}  ${outcomeText(entry.outcome)}${entry.note ? `  ${entry.note}` : ""}`).join("\n"));
          return;
        }
        case "check": {
          const id = positionals[1];
          const all = store.list();
          const selected = id ? all.filter(def => def.id === id) : all;
          if (id && !selected.length) die(t("No such monitor: {0}", id));
          if (!selected.length) { emit(flags, [], () => t("No monitors. Add one: braavo monitor add <url>")); return; }
          const now = new Date();
          const results: Array<CheckOutcome | { id: string; kind: "not-due" | "failed"; error?: string }> = [];
          for (const def of selected) {
            if (flags.due === true && !isDue(def, store.readState(def.id).state, now)) { results.push({ id: def.id, kind: "not-due" }); continue; }
            try {
              results.push(await interruptible(() => t("Local waiting has a deadline. Remote work may continue after cancellation or timeout."), signal => checkMonitor(def, { store, signal, now })));
            } catch (e) {
              results.push({ id: def.id, kind: "failed", error: (e as Error).message });
              process.exitCode = EXIT.GENERAL;
            }
          }
          const summaries: Record<string, string> = {};
          if (flags.summarize === true) {
            const changed = results.filter((r): r is CheckOutcome => r.kind === "changed");
            if (changed.length) {
              const host = resolveOllamaHost(flag(flags, "host"));
              try {
                const model = await resolveOllamaModel(host, flag(flags, "model"));
                for (const outcome of changed) {
                  const def = selected.find(d => d.id === outcome.id)!;
                  const spin = flags.json ? undefined : ui.spinner(t("summarizing with {0}…", model));
                  const res = await interruptible(() => t("Local waiting has a deadline. Remote work may continue after cancellation or timeout."), signal => ollamaChat(host, model, summaryPrompt(def, outcome), { signal }));
                  spin?.stop();
                  summaries[outcome.id] = res.content;
                }
              } catch (e) {
                if (e instanceof OllamaUnreachableError) die(e.message);
                throw e;
              }
            }
          }
          emit(flags, results.map(r => ({ ...r, summary: summaries[r.id] })), () => results.map(r => {
            const head = `${ui.bold(r.id)}  ${r.kind === "not-due" ? t("not due") : outcomeText(r.kind)}`;
            if (r.kind === "failed") return `${head}  ${"error" in r ? r.error : ""}`;
            if (r.kind !== "changed" || !("added" in r)) return head;
            const lines = [head];
            for (const change of r.changes) {
              if (change.kind === "price") lines.push(`  ${t("prices: {0} → {1}", r.previousPrices.join(", ") || "—", r.prices.join(", ") || "—")}`);
              else if (change.kind === "plans") lines.push(`  ${t("plans: +{0} −{1}", change.added.join(", ") || "—", change.removed.join(", ") || "—")}`);
              else if (change.kind === "promo") lines.push(`  ${t("promotion: {0}", [...change.added.map(v => `+${v}`), ...change.removed.map(v => `−${v}`)].join(" · "))}`);
              else if (change.kind === "release") lines.push(`  ${t("new release: {0}", change.added.join(", "))}`);
            }
            for (const line of r.added.slice(0, 5)) lines.push(ui.dim(`  + ${line.slice(0, 160)}`));
            for (const line of r.removed.slice(0, 5)) lines.push(ui.dim(`  - ${line.slice(0, 160)}`));
            if (summaries[r.id]) lines.push("", summaries[r.id]);
            return lines.join("\n");
          }).join("\n"));
          return;
        }
        default:
          usage("usage: braavo monitor add <url> [--every 6h] [--notify price,plans,promo,release,text] [--label <text>] | list | rm <id> | check [<id>] [--due] [--summarize [--model <name>] [--host <url>]] | log <id>");
      }
      return;
    }

    case "code": {
      // Our own coding agent (plan 3.2; FK-1–FK-3) on the user's own key or local model: reads and
      // edits files under --dir, shows every change as a diff, asks before writing, `undo` restores.
      const { join, resolve } = await import("node:path");
      const { loadHooks, mayAutoApply, runCoder, undoSession } = await import("./daemon/coder");
      const checkpointDir = join(CONFIG_DIR, "checkpoints");
      const codeUsage = "usage: braavo code <task> [--start-code <id> | --resume-code <id>] [--evidence] [--dir <path>] [--model PROVIDER/model | --preset <id>] [--effort low|medium|high] [--review-turns] [--plan [--review-draft PLAN|SPEC [--track-draft <name>]]] [--yes] [--allow-web <domain,...>] [--review-model PROVIDER/model] [--budget <usd>] [--project-hooks] [--event-hooks [--project-events]] [--shell] [--max-turns <n>] | undo [--session <id> [--dir <path>]]";
      const resume = flags["resume-code"] !== undefined;
      const localId = flag(flags, resume ? "resume-code" : "start-code");
      if (Object.keys(flags).some(k => /^(start|resume)-code=/.test(k)) ||
          ((resume || flags["start-code"] !== undefined) &&
            (!localId || !/^[A-Za-z0-9_-]{1,64}$/.test(localId) || positionals[0] === "undo" ||
              !/^(OLLAMA|LMSTUDIO)\/[^\s]+$/i.test(flag(flags, "model") ?? "") || /cloud/i.test(flag(flags, "model") ?? "") ||
              Object.keys(flags).some(k => !["dir", "model", resume ? "resume-code" : "start-code"].includes(k) ||
                language.argv.filter(a => a === "--" + k).length !== 1)))) usage(codeUsage);
      const kind = flag(flags, "review-draft");
      if (Object.keys(flags).some(k => k.startsWith("review-draft=")) ||
          (flags["review-draft"] !== undefined && ((kind !== "PLAN" && kind !== "SPEC") ||
            flags.plan !== true || language.argv.filter(a => a === "--review-draft").length !== 1 ||
            language.argv.filter(a => a === "--plan").length !== 1 ||
            ["yes", "shell", "json", "evidence", "project-hooks"].some(k => flags[k] !== undefined)))) usage(codeUsage);
      const track = flag(flags, "track-draft");
      if (Object.keys(flags).some(k => k.startsWith("track-draft=")) ||
          (flags["track-draft"] !== undefined && (!kind || !track || !/^[A-Za-z0-9_-]{1,64}$/.test(track) ||
            !/^(OLLAMA|LMSTUDIO)\/[^\s]+$/i.test(flag(flags, "model") ?? "") || /cloud/i.test(flag(flags, "model") ?? "") ||
            Object.keys(flags).some(k => !["dir", "model", "plan", "review-draft", "track-draft"].includes(k) ||
              language.argv.filter(a => a === "--" + k).length !== 1)))) usage(codeUsage);
      const evidence = flags.evidence === true;
      if (Object.keys(flags).some(k => k.startsWith("evidence=")) ||
          (flags.evidence !== undefined && (!evidence || positionals[0] === "undo" ||
            language.argv.filter(a => a === "--evidence").length !== 1))) usage(codeUsage);
      if ((flags.session !== undefined && !/^[A-Za-z0-9_-]{1,80}$/.test(flag(flags, "session") ?? "")) ||
          Object.keys(flags).some(k => /^(session|dir)=/.test(k)) ||
          ["session", "dir"].some(k => flags[k] !== undefined && (!flag(flags, k)?.trim() ||
            language.argv.filter(a => a === "--" + k).length !== 1)) ||
          (positionals[0] === "undo" ? positionals.length !== 1 ||
            (flags.json !== undefined && (flags.json !== true || language.argv.filter(a => a === "--json").length !== 1)) ||
            language.argv.some(k => k.startsWith("--") && k !== "--session" && k !== "--json" &&
              !(k === "--dir" && flags.session)) : flags.session !== undefined)) usage(codeUsage);
      if (Object.keys(flags).some(k => k.startsWith("preset=")) ||
          (flags.preset !== undefined && (positionals[0] === "undo" || !flag(flags, "preset") ||
            language.argv.filter(arg => arg === "--preset").length !== 1 ||
            Object.keys(flags).some(k => /^(model|effort)(=|$)/.test(k))))) usage(codeUsage);
      const events = flags["event-hooks"] === true;
      if (["--event-hooks", "--project-events"].some(opt => language.argv.filter(a => a === opt).length > 1) ||
          Object.keys(flags).some(k => /^(event-hooks|project-events)=/.test(k)) ||
          (flags["event-hooks"] !== undefined && !events) ||
          (flags["project-events"] !== undefined && (!events || flags["project-events"] !== true)) ||
          (events && (positionals[0] === "undo" || flags.plan !== undefined || flags["review-turns"] !== undefined))) usage(codeUsage);
      const reviewId = flag(flags, "save-review") ?? flag(flags, "reopen-review");
      const reviewTurns = !!reviewId || flags["review-turns"] === true;
      if (Object.keys(flags).some(k => k.startsWith("review-turns=")) ||
          (flags["review-turns"] !== undefined && (!reviewTurns || positionals[0] === "undo" ||
            ["shell", "plan", "project-hooks", "yes"].some(k => flags[k] !== undefined)))) usage(codeUsage);
      if (reviewTurns && !(process.stdin.isTTY && process.stdout.isTTY && (!evidence || process.stderr.isTTY))) die(t("Turn review requires an interactive terminal."));
      if (positionals[0] === "undo") {
        const restored = await reviewedRestore(reply => undoSession(checkpointDir, flag(flags, "session"), flag(flags, "dir") ?? process.cwd(), reply));
        emit(flags, { restored }, () => t("File undo does not restore dialogue or reverse shell and hook effects.") + "\n" + (restored.length ? t("Reverted {0} file(s): {1}", restored.length, restored.join(", ")) : t("Nothing to undo.")));
        return;
      }
      // KOD-02, OFF: a session the local daemon started for the phone. Its task comes from there, its questions go there.
      const job = phoneCodeEnabled() && flags["phone-job"] !== undefined
        ? await (await import("./daemon/code-job-child")).openCodeJob(() => usage(codeUsage)) : undefined;
      const task = (job?.task ?? positionals.join(" ")).trim();
      if (!task) usage(codeUsage);
      let root = resolve(flag(flags, "dir") ?? process.cwd());
      // KOD-06: with the switch off a session that asks for its own copy is refused, never run in the person's folder.
      const copying = Object.keys(flags).some(k => /^copy(=|$)/.test(k));
      if (copying && !workCopiesEnabled()) usage(codeUsage);
      if (copying && (flags.copy !== true || language.argv.filter(a => a === "--copy").length !== 1)) usage((await import("./daemon/work-copy-cli")).COPIES_USAGE);
      let eventHooks = events ? (await import("./daemon/event-hooks")).loadEventHooks(CONFIG_DIR, root, flags["project-events"] === true) : undefined;
      const { parseModelFlag } = await import("./forge/daemon-client");
      const { detectUserModels } = await import("./daemon/chat");
      const { suggestModel } = await import("./core/templates");
      const { prepareCall, goalProvider } = await import("./daemon/provider");
      const preset = flags.preset === undefined ? undefined :
        (await import("./daemon/settings-import")).loadPreset(CONFIG_DIR, flag(flags, "preset")!);
      if (flags.preset !== undefined && !preset) die(t("Unknown or invalid local preset."));
      const keys = makeKeyStore();
      const modelFlag = preset?.model ?? flag(flags, "model");
      let target = modelFlag ? parseModelFlag(modelFlag) : undefined;
      if (modelFlag && !target) usage(codeUsage);
      if (!target) {
        const s = suggestModel("strong", await detectUserModels(keys.list().map(e => e.provider)));
        if (s.status !== "ok") die(t("No usable model. Add a key (braavo keys add <provider>) or pull a local model."));
        target = { provider: s.provider, model: s.model };
      }
      const credentials = (await import("./daemon/credential-scope")).credentialScope();
      // KOD-10: the coder and the second-model reviewer share one optional session budget.
      const budgetFlag = flag(flags, "budget");
      const budgetUsd = budgetFlag === undefined ? null : Number(budgetFlag);
      // A bare `--budget`, `--budget=5` or a repeated flag must not read as "no budget".
      if ((flags.budget !== undefined && budgetFlag === undefined) || Object.keys(flags).some(k => k.startsWith("budget=")) || process.argv.filter(a => a === "--budget").length > 1) usage(codeUsage);
      if (budgetUsd !== null && (!budgetFlag?.trim() || !Number.isFinite(budgetUsd) || budgetUsd < 0)) usage(codeUsage);
      const { SessionSpend } = await import("./daemon/review-spend");
      const spend = new SessionSpend(budgetUsd, (await import("./daemon/pricing")).loadPriceOverrides(join(CONFIG_DIR, "prices.json")));
      const CODE_MAX_TOKENS = 16_000, REVIEW_MAX_TOKENS = 400;
      const sessionId = (await import("node:crypto")).randomUUID();
      // EK2-08, OFF: undefined unless BRAAVO_USAGE_REPORTS=1. Whatever goes wrong here, the run itself goes on.
      // On, it does turn off the Anthropic SDK's hidden retries (docs/run-accounting.md).
      const runAccount = process.env.BRAAVO_USAGE_REPORTS === "1"
        ? await import("./daemon/code-accounts").then(m => m.startRun(CONFIG_DIR, sessionId, task, loadConfig))
          .catch(() => { console.error(t("This run cannot be recorded. Its calls will not be reported.")); return undefined; }) : undefined;
      const usageDeps = runAccount ? { usage: runAccount.sink } : {};
      // KOD-10, OFF: undefined unless BRAAVO_SPEND_HOLDS=1. Coder and reviewer calls then share the budgets on the platform too.
      const holdDeps = { gate: (await import("./daemon/spend-holds")).codeHolds(sessionId, loadConfig) };
      const deps = { keys, credentials, maxTokens: CODE_MAX_TOKENS, ...usageDeps, ...holdDeps };
      const rawCall = prepareCall({ ...target!, effort: preset?.effort ?? flag(flags, "effort") },
        localId || track || reviewId ? { ...goalProvider(deps), requireFinish: true } : deps);
      if (!rawCall.ok) die(rawCall.message);
      const call = spend.meter(rawCall, "coder", target!, CODE_MAX_TOKENS);
      // FK-9: optional second model that reviews every diff before it is applied.
      const reviewFlag = flag(flags, "review-model");
      const reviewTarget = reviewFlag ? parseModelFlag(reviewFlag) : undefined;
      if (reviewFlag && !reviewTarget) usage(codeUsage);
      const rawReviewer = reviewTarget ? prepareCall(reviewTarget, { keys, credentials, maxTokens: REVIEW_MAX_TOKENS, ...usageDeps, ...holdDeps }) : undefined;
      if (rawReviewer && !rawReviewer.ok) die(rawReviewer.message);
      const reviewer = rawReviewer?.ok ? spend.meter(rawReviewer, "reviewer", reviewTarget!, REVIEW_MAX_TOKENS) : undefined;
      const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && (!evidence || process.stderr.isTTY));
      const promptOutput = evidence ? process.stderr : process.stdout;
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.once("SIGINT", interrupt);
      job?.onStop(interrupt);
      const askApproval = (question: string, review = false) => new Promise<string>((resolve, reject) => {
        controller.signal.throwIfAborted();
        const rl = createInterface({ input: process.stdin, output: promptOutput });
        let answered = false;
        const close = () => rl.close();
        controller.signal.addEventListener("abort", close, { once: true });
        rl.once("SIGINT", () => controller.abort());
        rl.once("close", () => {
          controller.signal.removeEventListener("abort", close);
          if (answered) return;
          if (review) reject(new CommandInterruptedError(t("Review interrupted. The edit remains on disk.")));
          else { controller.abort(); resolve("no"); }
        });
        rl.question(question, answer => { answered = true; resolve(review ? answer : answer.trim()); rl.close(); });
      });
      const preview = (line: string) => {
        if (!evidence) console.log(line);
        else if (interactive) console.error(line);
      };
      // Ilık Grafit ANSI 256 (dark/light): diff add 153/25, remove 217/131, hunk + secondary 247/242, review ok 247/242, risky 179/136.
      const codeTheme = detectTheme(process.env, process.stdout);
      const color = (dark: number, light: number, text: string) => (codeTheme.color ? `\x1b[38;5;${codeTheme.light ? light : dark}m${text}\x1b[0m` : text);
      const paint = (diff: string) => diff.split("\n").map(l => (l.startsWith("+") && !l.startsWith("+++") ? color(153, 25, l) : l.startsWith("-") && !l.startsWith("---") ? color(217, 131, l) : l.startsWith("@@") ? color(247, 242, l) : l)).join("\n");
      let applyAll = has(flags, "yes"); let warned = false;
      const approve = async (change: { path: string; diff: string; protected?: boolean; review?: { verdict: string; reason: string } }): Promise<boolean> => {
        preview(`\n${paint(change.diff)}`);
        if (change.review) preview(change.review.verdict === "ok" ? color(247, 242, `review: ${change.review.verdict} · ${change.review.reason}`) : color(179, 130, `review: ${change.review.verdict} · ${change.review.reason}`));
        // A risky review always asks a human, even with --yes; without a terminal it is refused.
        const risky = change.review?.verdict === "risky";
        if (localId && !interactive) {
          if (!warned) console.error(t("Local session edits need a terminal."));
          warned = true;
          return false;
        }
        if (applyAll && mayAutoApply(change)) return true;
        if (job) return job.ask({ kind: "change", path: change.path, diff: change.diff, ...(change.review ? { review: change.review } : {}) });
        if (!interactive) {
          if (!warned) { warned = true; console.error(applyAll ? t("A protected path or risky change needs a human in a terminal; --yes does not cover it.") : t("Writes need confirmation: run in a terminal or pass --yes.")); }
          return false;
        }
        if (localId || reviewId) return /^(y|yes)$/i.test(await askApproval(t("Apply this change? [y/N] ")));
        const answer = await askApproval(`${t("Apply this change? [y]es / [n]o / [a]ll")} `);
        if (/^a/i.test(answer.trim())) { applyAll = mayAutoApply(change) || applyAll; return true; }
        return /^y/i.test(answer.trim());
      };
      // FK-15: sandboxed commands; each one is asked in the terminal, --yes never covers them.
      let warnedShell = false;
      const approveCommand = async (command: string): Promise<boolean> => {
        if (job) return job.ask({ kind: "command", command });
        if (!interactive) { if (!warnedShell) { warnedShell = true; console.error(t("Commands need confirmation in a terminal.")); } return false; }
        const answer = await askApproval(`\n${t("File undo cannot reverse this command or its side effects.")}\n$ ${command}\n${t("Run this command in the sandbox? [y]es / [n]o")} `);
        return /^y/i.test(answer.trim());
      };
      // KOD-09, OFF: undefined unless BRAAVO_CODING_COMPLETION=1; then it needs a signed-in, enrolled computer.
      const completion = localId && process.env.BRAAVO_CODING_COMPLETION === "1"
        ? await import("./daemon/executor-command").then(m => { const cfg = loadConfig(); requireAuth(cfg);
          return m.localCompletion({ cfg, folder: checkpointDir, root, id: localId }); }).catch((error: Error) => die(error.message)) : undefined;
      const session = localId ? await import("./daemon/code-session").then(({ codeSession, SessionLocked }) => {
        try { return codeSession(checkpointDir, root, localId, task, modelFlag!, resume, completion); }
        catch (error) {
          if (error instanceof SessionLocked) {
            if (error.status === "present") die(t("The local writer may still be active. Wait for it to exit. Keep the lock."));
            if (error.status === "missing") die(t("The recorded writer process was not found. Edits or turns may be unrecorded. Keep the lock and inspect the project changes before starting a separate session."));
            die(t("Cannot verify the local writer. Keep the lock. Check the original session before continuing."));
          }
          die(t("Cannot open session. Check the ID, task, model, directory and remaining turns."));
        }
      }) : undefined;
      // Last, so that nothing above can end the command and leave a copy behind.
      if (copying) await job?.hold();
      const copy = copying ? await (await import("./daemon/work-copy-cli")).openWorkCopy(root, sessionId, line => console.error(credentials.mask(line)), die) : undefined;
      if (copy) {
        root = copy.root;
        void job?.copy(copy.id, copy.uncommitted);
        // The copy's own file, as it is committed.
        if (eventHooks) try { eventHooks = (await import("./daemon/event-hooks")).loadEventHooks(CONFIG_DIR, root, flags["project-events"] === true); }
        catch (error) { await copy.end(true); throw error; }
      }
      let copyStays = false;
      if (!evidence) console.error(`${target!.provider}/${credentials.mask(target!.model)} · ${credentials.mask(root)}${has(flags, "plan") ? " · plan" : ""}`);
      if (reviewTurns && !reviewId) console.error(t("Review one edit per turn. Rewind restores the file and active dialogue only. Shell and hook effects cannot be undone."));
      const store = track ? (await import("./daemon/draft-state")).draftState(CONFIG_DIR, root, track) : undefined;
      let reserved: string | undefined;
      // KOD-07, OFF: what the person wrote on the phone when they rejected the last draft goes to the agent with this one.
      let remarks: import("./daemon/draft-remark").DraftRemarks | undefined;
      let remark: import("./daemon/draft-remark").Remark | undefined;
      if (track && (kind === "PLAN" || kind === "SPEC")) {
        const wanted = (await import("./forge/artifact-review-client")).reviewWordsEnabled();
        const { marked, openRemarks } = await import("./daemon/draft-remark");
        try {
          remarks = openRemarks(CONFIG_DIR, wanted);
          remark = wanted ? remarks?.waiting(root, track, kind) : undefined;
        } catch { if (wanted) console.error(t("Your words from the phone could not be read on this computer. Add them to the task yourself.")); }
        if (remark) console.error(t("The agent gets your words about the rejected draft:") + "\n" + marked(remark.words, "  | "));
      }
      const draft = kind === "PLAN" || kind === "SPEC"
        ? {
          kind,
          slot: new (await import("./daemon/review-draft")).DraftSlot(store ? k => reserved = store.begin(k) : undefined),
          checkPending: store ? () => {
            const live = store.read();
            if (live.phase !== "pending" || live.kind !== kind || live.revision !== reserved) throw new Error("Draft superseded");
          } : undefined,
        } as const : undefined;
      let completed = false;
      if (reviewId) console.error(t("Saving local dialogue and file checkpoints. Shell and hook effects cannot be undone."));
      const saved = reviewId ? await import("./daemon/saved-review")
        .then(({ savedReview }) => savedReview(CONFIG_DIR, root, reviewId, flags["save-review"] !== undefined, modelFlag))
        .catch(() => die(t("Review unavailable. Check files, history and revision before retrying."))) : undefined;
      let edited = false;
      const maxTurns = session?.remaining ?? Math.min(Number(flag(flags, "max-turns")) || 25, 100);
      // EK2-08: the last step of every end, after everything local is finished and shown; Ctrl-C now stops only the
      // sending. A run that failed, was cut or ran out of turns is reported too, but never counts as a finished one.
      const reportRun = async (ended?: { stopReason: string; turns: number }) => {
        if (!runAccount) return;
        const sending = new AbortController();
        const stopSending = () => sending.abort();
        const cut = controller.signal.aborted;
        if (cut) sending.abort();
        else { process.off("SIGINT", interrupt); process.on("SIGINT", stopSending); }
        const sent = await runAccount.finish(sending.signal, !cut && ended?.stopReason === "end_turn" && ended.turns <= maxTurns);
        if (!cut) { process.off("SIGINT", stopSending); process.once("SIGINT", interrupt); }
        if (!evidence && sent && sent.reported + sent.notReported) console.error(t("Usage reports: {0} reported · {1} not reported", sent.reported, sent.notReported));
      };
      const result = await runCoder({
        savedReview: saved,
        localSession: session,
        onEvidence: evidence ? report => {
          console.log(JSON.stringify(report));
          if (report.run !== "completed") process.exitCode = EXIT.GENERAL;
        } : session || store ? report => { completed = report.run === "completed"; } : undefined,
        eventHooks,
        reviewTurn: reviewTurns ? async () => {
          const { readTurnDecision } = await import("./daemon/turn-rewind");
          const decision = await readTurnDecision(() =>
            askApproval(t("Rewind this edit and its dialogue? Type rewind, or press Enter to keep it. "), true));
          if (decision === "rewind") applyAll = false;
          return decision;
        } : undefined,
        web: { allow: (flag(flags, "allow-web") ?? "").split(",").map(d => d.trim().toLowerCase().replace(/^\*\./, "")).filter(d => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) },
        reviewer,
        onReview: review => spend.record(review),
        shell: has(flags, "shell") ? { approve: approveCommand } : undefined,
        hooks: saved || session || store ? undefined : loadHooks([join(CONFIG_DIR, "hooks.json"), ...(has(flags, "project-hooks") ? [join(root, ".braavo", "hooks.json")] : [])], { userFile: join(CONFIG_DIR, "hooks.json"), privateReport: evidence }),
        root, task: resume ? "Continue the interrupted task from the current files. Inspect them before editing. Previous dialogue is unavailable. Task: " + task
          : remark ? (await import("./daemon/draft-remark")).taskWithRemark(task, remark) : task,
        call, draft, plan: has(flags, "plan"), maxTurns, approve, checkpointDir, sessionId, signal: controller.signal,
        onEvent: evidence ? undefined : ev => {
          job?.event(ev, text => credentials.mask(text));
          if (ev.type === "change" && ev.applied) edited = true;
          if (ev.type === "text") { if (!draft) process.stdout.write(ev.text); }
          else if (ev.type === "tool") console.error(color(243, 243, credentials.mask(`· ${ev.name} ${ev.summary}`)));
        },
      }).catch(error => {
        void job?.failed(credentials.mask((error as Error).message));
        if (saved && controller.signal.aborted) throw new CommandInterruptedError(t("Review interrupted. Check the saved session before continuing."));
        if (!evidence && !session && !store) throw error;
        process.exitCode = controller.signal.aborted || error instanceof CommandInterruptedError ? EXIT.INTERRUPTED : EXIT.GENERAL;
        return undefined;
      }).finally(async () => {
        await job?.hold();
        // The daemon holds its Stop back until it hears the end, also when closing the copy fails: the copy then stays.
        copyStays = !!copy;
        try { copyStays = await copy?.end() ?? false; }
        finally { await job?.end(copyStays, spend.spentUsd); }
        saved?.close();
        // KOD-10: result record (budget, spend per role, reviewer verdicts); no key, diff or prompt.
        if (reviewer || spend.budgetUsd !== null) { try { spend.write(checkpointDir, sessionId); } catch { /* best effort */ } }
      }).catch(async error => { await reportRun(); throw error; });
      if (store && draft) {
        let published = false;
        try {
          const item = draft.slot.current();
          if (result && completed && item && item.revision === reserved && !controller.signal.aborted) {
            published = store.finish(item.kind, item.revision, result.text);
            // A draft that failed leaves them for the next one.
            if (published && remark) try { remarks?.given(root, track!, remark); } catch { /* they go again with the next draft, or end by age */ }
          }
        } finally {
          try { remarks?.close(); } catch { /* already closed */ }
          try { if (!published && reserved) store.cancel(draft.kind, reserved); }
          finally { store.close(); }
        }
        if (!published) await reportRun(result);
        if (!published) die(t("Local draft unavailable or changed. Nothing sent or approved."),
          controller.signal.aborted ? EXIT.INTERRUPTED : EXIT.GENERAL);
      }
      if (session) {
        completed = Boolean(result && completed && !controller.signal.aborted);
        const notice = await session.finish(completed);
        if (completed && notice === "delivered") console.error("\n" + t("Local session finished. Work unverified. Completion notice delivered."));
        else if (completed && notice) console.error("\n" + t("Local session finished. Work unverified. Completion notice unknown; it is not sent again."));
        else if (completed) console.error("\n" + t("Local session finished. Work unverified. No remote notice sent."));
        else {
          process.exitCode ||= EXIT.GENERAL;
          console.error(t("Session incomplete. Resume with the same task, model and directory if turns remain.") + " --resume-code " + localId);
        }
        if (edited) console.error("braavo code undo --session " + sessionId);
      }
      try {
        if (!result || evidence) return;
        if (result.stopReason === "sandbox_unavailable") die(result.text);
        if (saved) {
          console.error("\nbraavo code --reopen-review " + reviewId);
          return;
        }
        if (session) return;
        if (draft) {
          const item = draft.slot.current();
          if (!item) { await reportRun(result); die(t("No complete review draft. Nothing sent.")); }
          process.stdout.write(result.text);
          console.error("\n" + t("Local {0} draft · revision {1} · SHA-256 {2} · not sent or approved.", item.kind, item.revision, item.digest));
          return;
        }
        process.stdout.write("\n");
        if (!has(flags, "plan") && (!result.changes.length || (copy && !copyStays))) console.error(t("No edits retained in this session."));
        else if (!has(flags, "plan")) console.error(t("Changes: {0} file(s) · undo: braavo code undo", result.changes.length) + " --session " + sessionId + (copy ? copy.undoFrom : ""));
        return;
      } finally { await reportRun(result); }
    }

    case "company": {
      // Local company on the daemon (Şirket / Company): hire the starter
      // agents, show the org panel, tune agents, add watch routines. Cloud companies stay under `agent`/`use`.
      // MAL-10: said before the daemon is asked: in the person's language, and also when an older daemon is running.
      if (positionals[0] === "hire-cli" && positionals[1] === "codex") die(codexEmployeeUnavailable());
      const paths = daemonPaths();
      const live = runningDaemon(paths);
      if (!live) die(t("The daemon is not running. Start it: braavo daemon start"));
      const { DaemonClient, DaemonRequestError, parseModelFlag } = await import("./forge/daemon-client");
      const client = new DaemonClient({ port: live!.port, token: ensureToken(paths) });
      const call = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
        try { return await client.json<T>(method, path, body); }
        catch (error) { if (error instanceof DaemonRequestError) die(error.message); throw error; }
      };
      const sub = positionals[0] ?? "show";
      const companyUsage = "usage: braavo company init <name> [--mission <text>] [--templates all|id,...] [--watch <urls>|@file] [--release-watch <urls>|@file] [--timezone <tz>] | show | tui | hire [...] | set <agent> [--model PROVIDER/model] [--effort low|medium|high|default] [--pause|--resume] | watch <name> --urls <urls>|@file [--every 6h] | run <routine> | findings [--role <role>] | prices [--url <url>] | budget <usd|none> | set <agent> --budget <usd|none> | set <agent> --skills <a,b>|none | task add <title> --agent <name> [--body <text>] [--priority <n>] | task list [--status OPEN|RUNNING|DONE|FAILED|CANCELLED] | task show|run|cancel|reopen <id> | hire-cli <claude-code|gemini> --workdir <path> [--name <n>] [--approvals ask|edits|readonly] [--reports-to <agent>] | approvals [show <id>] | approve <id> [--deny] | stop | resume | goal add <title> [--body <text>] [--manager <agent>] [--run] | goal list | goal show <id> | goal run <id> [--again <what is missing>] | goal revision <full-id> --tenant <id> | goal verify <full-id> --tenant <id> [--finish] | usage [status|link <platform-company-id>|retry] | trigger add rss|web <url> --agent <a> [--every 30m] | trigger add files <folder> --agent <a> [--pattern *.pdf] [--title <t>] [--body <b>] | trigger add github <owner/repo> --agent <a> [--events issues,pull_request,release,workflow_run] [--webhook] [--every 5m] | trigger add slack --agent <a> [--events mention,dm] [--channels C0123ABCD,...] | trigger list | trigger check|on|off|rm <id> | set <agent> --workdir <path> --approvals ask|edits|readonly | memory [list|search <words> [--scope <scope>]|cat <path>|edit <path> --text <text>|@file|core <agent> --text <text>|@file|embed <ollama-model>|off] [--company <id>] [--json]";
      // This command sends "allow" at once: a word or flag it does not know ("deny", "--reject", "--advice", "--deny=true") must not end as an approval.
      if (sub === "approve" && (positionals.length !== 2 || Object.keys(flags).some(k => !["deny", "json", "company", "yes", "api", "allow-custom-host"].includes(k)) ||
          ["deny", "json", "yes", "allow-custom-host"].some(k => flags[k] !== undefined && !has(flags, k)))) usage(companyUsage);
      /** Comma list or @file (every http(s) URL in it, e.g. a KAYNAKLAR.md), deduplicated, at most 20. */
      const urlList = async (value: string | undefined): Promise<string[]> => {
        if (!value) return [];
        let text = value;
        if (value.startsWith("@")) { const { readFileSync } = await import("node:fs"); text = readFileSync(value.slice(1), "utf8"); }
        const found = text.match(/https?:\/\/[^\s<>()"'`\]|,]+/g) ?? [];
        return [...new Set(found.map(u => u.replace(/[.;:]+$/, "")))].slice(0, 20);
      };
      const tz = flag(flags, "timezone");
      const lang = getLocale() === "tr" ? "tr" : "en";
      const pickCompany = async (): Promise<string> => {
        const explicit = flag(flags, "company");
        if (explicit) return explicit;
        const response = riskView
          ? await client.json<{ companies: Array<{ id: string }> }>("GET", "/companies").catch(() => die(t("Risk unknown")))
          : await call<{ companies: Array<{ id: string }> }>("GET", "/companies");
        if (riskView && (!Array.isArray(response?.companies) || response.companies.some(c => typeof c?.id !== "string"))) die(t("Risk unknown"));
        const { companies } = response;
        if (!companies.length) die(t("No company yet. Create one: braavo company init <name>"));
        if (companies.length > 1) die(t("Several companies; pass --company <id>."));
        return companies[0].id;
      };
      const hireBody = async () => {
        const templates = flag(flags, "templates");
        const urls: Record<string, string[]> = {};
        const watch = await urlList(flag(flags, "watch")); if (watch.length) urls["market-analyst/watch-competitors"] = watch;
        const release = await urlList(flag(flags, "release-watch")); if (release.length) urls["release-tracker/watch-releases"] = release;
        return { templates: !templates || templates === "all" ? "all" : templates.split(",").map(x => x.trim()), urls, ...(tz ? { timezone: tz } : {}), locale: lang };
      };
      const reportHire = (r: { agents: Array<{ id: string; name: string }>; skipped: string[]; needsSetup: Array<{ agentId: string; reason: string; provider?: string }>; needsUrls: string[] }) => {
        const lines = [t("Hired {0} agents", r.agents.length)];
        const nameOf = (id: string) => r.agents.find(a => a.id === id)?.name ?? id;
        if (r.needsSetup.length) lines.push(t("Needs setup: {0}", r.needsSetup.map(n => `${nameOf(n.agentId)} (${n.reason}${n.provider ? ` ${n.provider}` : ""})`).join(", ")));
        if (r.needsUrls.length) lines.push(t("Needs URLs for: {0} (pass --watch or --release-watch)", r.needsUrls.join(", ")));
        return lines.join("\n");
      };
      const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(getLocale(), { dateStyle: "short", timeStyle: "short" }) : "—");

      if (sub === "init") {
        const name = positionals.slice(1).join(" ").trim();
        if (!name) usage(companyUsage);
        const { company } = await call<{ company: { id: string; name: string } }>("POST", "/companies", { name, mission: flag(flags, "mission") });
        const result = await call<any>("POST", `/companies/${company.id}/hire`, await hireBody());
        emit(flags, { company, ...result }, () => `${t("Company created: {0}", `${company.name} (${company.id})`)}\n${reportHire(result)}`);
        return;
      }
      // BRA-231: hard Stop. `stop` closes the gate, ends every running task and rejects every waiting approval; only `resume` opens it again.
      // The gate is daemon-wide, so this runs BEFORE pickCompany(): with several companies a stop must not ask for --company.
      if (sub === "stop" || sub === "resume") {
        // The gate is daemon-wide: a --company that was silently ignored would let the user think one company is spared.
        // Any form counts, also a bare `--company` with no value (which `flag()` reads as undefined).
        if (flags.company !== undefined) die(t("Stop and resume apply to every company; remove --company."));
        // A gate that could not be saved comes back as an error (HTTP 503) whose message says new work is NOT blocked.
        const r = await call<{ stopped: boolean; runs?: number; approvals?: number }>("POST", sub === "stop" ? "/stop" : "/resume", {});
        emit(flags, r, () => (sub === "stop"
          ? t("Stopped: {0} running, {1} approvals cancelled. Nothing starts until: braavo company resume", r.runs ?? 0, r.approvals ?? 0)
          : t("Resumed: work may start again.")));
        return;
      }
      const companyId = await pickCompany();
      if (sub === "tui") {
        // The company panel in the terminal: agents, budgets and tasks, refreshed every few seconds.
        if (!process.stdin.isTTY || !process.stdout.isTTY) die(t("This view needs an interactive terminal."));
        const { runCompanyTui } = await import("./forge/company-tui");
        const money = (v: number | null) => (v === null ? "—" : `$${v.toFixed(2)}/month`);
        await runCompanyTui({
          input: process.stdin, output: process.stdout,
          load: async () => ({
            panel: await client.json<any>("GET", `/companies/${companyId}/panel`),
            tasks: (await client.json<{ tasks: any[] }>("GET", `/companies/${companyId}/tasks`)).tasks,
          }),
          act: async (action) => {
            switch (action.type) {
              case "pause": case "resume": {
                const { agent } = await client.json<{ agent: { name: string } }>("PATCH", `/agents/${action.agentId}`, { status: action.type === "pause" ? "paused" : "idle" });
                return t("Agent updated: {0}", agent.name);
              }
              case "agent-budget":
                await client.json("PATCH", `/agents/${action.agentId}`, { budgetUsdMonthly: action.usd });
                return t("Budget set: {0}", money(action.usd));
              case "company-budget":
                await client.json("PATCH", `/companies/${companyId}`, { monthlyBudgetUsd: action.usd });
                return t("Budget set: {0}", money(action.usd));
              case "task-add": {
                const { task } = await client.json<{ task: { title: string } }>("POST", `/companies/${companyId}/tasks`, { title: action.title, assignee: action.agentId });
                return t("Task added: {0}", task.title);
              }
              case "task-run": {
                const { task } = await client.json<{ task: { title: string; status: string; note: string | null } }>("POST", `/tasks/${action.taskId}/run`);
                return `${task.title}: ${statusText(task.status)}${task.note ? ` · ${task.note}` : ""}`;
              }
              case "task-cancel": case "task-reopen": {
                const { task } = await client.json<{ task: { title: string; status: string } }>("PATCH", `/tasks/${action.taskId}`, { status: action.type === "task-cancel" ? "CANCELLED" : "OPEN" });
                return `${task.title}: ${statusText(task.status)}`;
              }
              default: return "";
            }
          },
        });
        return;
      }
      if (sub === "hire-cli") {
        // Plan 3.1: your own Claude Code or Gemini CLI as an employee, over ACP (Codex: not available yet).
        const engine = positionals[1];
        const workdir = flag(flags, "workdir");
        if (!engine || !workdir) usage(companyUsage);
        const { resolve } = await import("node:path");
        const manager = flag(flags, "reports-to");
        const managerId = manager ? (await call<any>("GET", `/companies/${companyId}/panel`)).agents.find((a: any) => a.id === manager || a.name.toLowerCase() === manager.toLowerCase() || a.role === manager)?.id : undefined;
        const { agent } = await call<{ agent: any }>("POST", `/companies/${companyId}/workers`, {
          engine, workdir: resolve(workdir!), name: flag(flags, "name"), role: flag(flags, "role"), approvalPolicy: flag(flags, "approvals") ?? "ask",
          ...(managerId ? { reportsToAgentId: managerId } : {}),
        });
        emit(flags, agent, () => t("CLI employee hired: {0}", `${agent.name} · ${agent.engine} · ${agent.workdir} · ${agent.approval_policy}`));
        return;
      }
      if (sub === "goal") {
        // Plan 4.5: a goal for the manager, who plans, hands steps to the team and re-plans when stuck.
        const action = positionals[1] ?? "list";
        const findGoal = async (ref: string | undefined) => {
          if (!ref) usage(companyUsage);
          const { goals } = await call<{ goals: any[] }>("GET", `/companies/${companyId}/goals`);
          const g = goals.find(x => x.id === ref || x.id.startsWith(ref!));
          if (!g) die(t("Agent or routine not found: {0}", ref!));
          return g;
        };
        if (action === "add") {
          const title = positionals.slice(2).join(" ").trim();
          if (!title) usage(companyUsage);
          const { goal } = await call<{ goal: any }>("POST", `/companies/${companyId}/goals`, { title, body: flag(flags, "body"), manager: flag(flags, "manager") });
          if (has(flags, "run")) await call("POST", `/goals/${goal.id}/run`);
          emit(flags, goal, () => `${t("Goal added: {0}", goal.title)}  ${goal.id}${has(flags, "run") ? `\n${t("Goal started: {0}", goal.id)}` : ""}`);
          return;
        }
        if (action === "list") {
          const { goals } = await call<{ goals: any[] }>("GET", `/companies/${companyId}/goals`);
          emit(flags, goals, () => goals.length ? goals.map(g => `${g.id.slice(0, 11)}  ${String(g.status).padEnd(8)} ${String(g.title).slice(0, 70)}${g.ledger ? ` · ${g.ledger.progress.length}/${g.ledger.plan.length}` : ""}${g.note ? ` · ${String(g.note).slice(0, 80)}` : ""}`).join("\n") : t("No goals yet."));
          return;
        }
        if (action === "revision" || action === "verify") {
          const goalId = positionals[2];
          const tenantId = flag(flags, "tenant");
          if (!tenantId || !goalId || !/^gl_[a-f0-9-]{36}$/.test(goalId)) usage(companyUsage);
          if (flags.finish !== undefined) {
            // The daemon asks the server itself; what this command could print as a pass is never sent.
            if (action !== "verify" || !has(flags, "finish")) usage(companyUsage);
            const done = await call<{ id: string; status: string; verification: { verifierId: string; at: string } }>("POST", `/goals/${goalId}/finish`, { tenantId });
            emit(flags, done, () => t("Goal finished: {0}. Checked by {1}, {2}.", done.id, done.verification.verifierId, when(done.verification.at)));
            return;
          }
          const { checkGoal, goalRevision } = await import("./daemon/goal-verification");
          const binding = { tenantId: tenantId!, companyId, goalId };
          const snapshot = () => call<Parameters<typeof goalRevision>[1]>("GET", `/goals/${goalId}`);
          const result = action === "revision"
            ? goalRevision(binding, await snapshot())
            : await checkGoal(cfg, binding, snapshot);
          if (!result) die("UNVERIFIED");
          emit(flags, result, () => JSON.stringify(result, null, 2));
          return;
        }
        if (action === "show") {
          const g = await findGoal(positionals[2]);
          const { goal } = await call<{ goal: any }>("GET", `/goals/${g.id}`);
          const { ledgerMarkdown, emptyLedger } = await import("./daemon/ledger");
          emit(flags, goal, () => ledgerMarkdown(goal, goal.ledger ?? emptyLedger(), goal.result).trimEnd() + (goal.note ? `\n\n${goal.note}` : ""));
          return;
        }
        if (action === "run") {
          const missing = flag(flags, "again")?.trim();
          if (flags.again !== undefined && !missing) usage(companyUsage);
          const g = await findGoal(positionals[2]);
          if (missing) {
            await call("POST", `/goals/${g.id}/again`, { missing });
            emit(flags, { id: g.id, running: true }, () => t("The goal goes on with what is missing: {0}", g.title));
            return;
          }
          await call("POST", `/goals/${g.id}/run`);
          emit(flags, { id: g.id, running: true }, () => t("Goal started: {0}", g.title));
          return;
        }
        usage(companyUsage);
      }
      if (sub === "trigger") {
        // Plan 5.4: rss <url> | web <url> | files <folder> | github <owner/repo> | slack → a task for --agent when something new happens.
        const action = positionals[1] ?? "list";
        if (action === "add") {
          const kind = positionals[2]; const target = positionals[3];
          if (!kind || (!target && kind !== "slack") || !flag(flags, "agent")) usage(companyUsage);
          const { resolve } = await import("node:path");
          const every = flag(flags, "every");
          const minutes = every ? (/^(\d+)h$/.exec(every) ? Number(/^(\d+)h$/.exec(every)![1]) * 60 : Number(every.replace(/m$/, ""))) : undefined;
          const { trigger, webhook } = await call<{ trigger: any; webhook?: { path: string; secret: string } }>("POST", `/companies/${companyId}/triggers`, {
            kind, agent: flag(flags, "agent"), name: flag(flags, "name"), title: flag(flags, "title"), body: flag(flags, "body"),
            ...(kind === "files" ? { path: resolve(target!), pattern: flag(flags, "pattern") }
              : kind === "slack" ? { ...(flag(flags, "events") ? { events: flag(flags, "events") } : {}), ...(flag(flags, "channels") ? { channels: flag(flags, "channels") } : {}) }
              : kind === "github" ? { repo: target, ...(flag(flags, "events") ? { events: flag(flags, "events") } : {}), mode: has(flags, "webhook") ? "webhook" : "poll", ...(minutes ? { everyMinutes: minutes } : {}) }
              : { url: target, ...(minutes ? { everyMinutes: minutes } : {}) }),
          });
          const port = runningDaemon(daemonPaths())?.port;
          emit(flags, webhook ? { ...trigger, webhook } : trigger, () => [
            t("Trigger added: {0}", `${trigger.name}  ${trigger.id}`),
            ...(webhook ? [t("Webhook address on this computer: {0}", `http://127.0.0.1:${port ?? "<port>"}${webhook.path}`), t("Webhook secret (shown once): {0}", webhook.secret)] : []),
          ].join("\n"));
          return;
        }
        if (action === "list") {
          const { triggers } = await call<{ triggers: any[] }>("GET", `/companies/${companyId}/triggers`);
          emit(flags, triggers, () => triggers.length ? triggers.map(x => `${x.id.slice(0, 11)}  ${x.kind.padEnd(5)} ${x.enabled ? "on " : "off"} ${String(x.name).slice(0, 70)}${x.last_fired_at ? ` · ${when(x.last_fired_at)}` : ""}${x.note ? ` · ${String(x.note).slice(0, 80)}` : ""}`).join("\n") : t("No triggers yet."));
          return;
        }
        const ref = positionals[2];
        if (!ref) usage(companyUsage);
        const { triggers } = await call<{ triggers: any[] }>("GET", `/companies/${companyId}/triggers`);
        const tr = triggers.find(x => x.id === ref || x.id.startsWith(ref!));
        if (!tr) die(t("Agent or routine not found: {0}", ref!));
        if (action === "check") { const r = await call<{ fired: number; note?: string }>("POST", `/triggers/${tr.id}/check`); emit(flags, r, () => `${tr.name}: ${r.fired}${r.note ? ` · ${r.note}` : ""}`); return; }
        if (action === "on" || action === "off") { await call("PATCH", `/triggers/${tr.id}`, { enabled: action === "on" }); emit(flags, { id: tr.id, enabled: action === "on" }, () => `${tr.name}: ${action}`); return; }
        if (action === "rm") { await call("DELETE", `/triggers/${tr.id}`); emit(flags, { id: tr.id, removed: true }, () => `${tr.name}: ✗`); return; }
        usage(companyUsage);
      }
      if (sub === "approvals" && riskView) {
        const { riskCard, riskLabels } = await import("./forge/command-risk");
        if (!/^co_[0-9a-f-]{1,80}$/.test(companyId)) die(t("Risk unknown"));
        const path = `/companies/${encodeURIComponent(companyId)}/approvals`;
        const read = async (ref: string) => {
          if (typeof ref !== "string" || !/^ap_[0-9a-f-]{1,80}$/.test(ref)) return riskCard("", undefined);
          try {
            const detail = await client.json<{ id: string; command: unknown }>("GET", path + "/" + ref);
            // The daemon resolves unique short references. A list row must match exactly.
            const resolved = positionals.length === 3 && /^ap_[0-9a-f]{8}[0-9a-f-]*$/.test(ref) &&
              typeof detail.id === "string" && detail.id.startsWith(ref) ? detail.id : ref;
            return riskCard(resolved, detail);
          } catch { return riskCard(ref, undefined); }
        };
        const cards: ReturnType<typeof riskCard>[] = [];
        if (positionals.length === 1) {
          const result = await client.json<{ approvals: Array<{ id: string; tool: string }> }>("GET", path + "?status=pending")
            .catch(() => die(t("Risk unknown")));
          if (!Array.isArray(result?.approvals) || result.approvals.length > 100) die(t("Risk unknown"));
          for (const row of result.approvals) cards.push(row?.tool === "execute" ? await read(row.id) : riskCard(row?.id, undefined));
        } else {
          if (positionals.length !== 3 || positionals[1] !== "show" || !/^ap_[0-9a-f-]{1,80}$/.test(positionals[2])) usage(companyUsage);
          cards.push(await read(positionals[2]));
        }
        emit(flags, cards, () => cards.length ? [
          t("Review only. Check the exact command before deciding."),
          ...cards.map(card => `${card.id ?? "?"}  ${riskLabels(card.risks)}`),
        ].join("\n") : t("No approvals waiting."));
        return;
      }
      if (sub === "approvals") {
        const { inspectHint, preview, renderInspection } = await import("./forge/approval-inspect");
        if (positionals.length > 1) {
          const ref = positionals[2];
          if (positionals[1] !== "show" || !ref || positionals.length !== 3 || !/^ap_[0-9a-f-]+$/.test(ref)) usage(companyUsage);
          const detail = await call<import("./forge/approval-inspect").ApprovalInspection>(
            "GET", `/companies/${encodeURIComponent(companyId)}/approvals/${encodeURIComponent(ref!)}`,
          );
          console.log(renderInspection(detail, !!flags.json));
          return;
        }
        const { approvals } = await call<{ approvals: Array<{ id: string; title: string; tool: string; paths: string[]; status: string; created_at: string }> }>("GET", `/companies/${companyId}/approvals?status=pending`);
        emit(flags, approvals, () => approvals.length ? approvals.map(a => {
          const row = `${a.id}  ${preview(a.tool).padEnd(8)} ${preview(a.title)}${a.paths.length ? " · " + preview(a.paths.join(", ")) : ""}  ${when(a.created_at)}`;
          return a.tool === "execute" ? row + "\n  " + inspectHint(a.id, companyId) : row;
        }).join("\n") : t("No approvals waiting."));
        return;
      }
      if (sub === "approve") {
        const ref = positionals[1];
        if (!ref) usage(companyUsage);
        const path = `/approvals/${encodeURIComponent(ref!)}`;
        type Decided = { approval: { id: string; status: string; title: string } };
        const { approval } = has(flags, "deny") ? await call<Decided>("POST", path, { decision: "reject" })
          : await client.json<Decided>("POST", path, { decision: "allow" }).catch(async (error: unknown) => {
            if (!(error instanceof DaemonRequestError)) throw error;
            if (error.code !== "managed_approval") return die(error.message);
            // ENT-11: a managed computer. Show the whole action, have the platform sign a yes to exactly that, hand it to the daemon.
            const managed = await import("./daemon/managed-decision");
            const question = managed.readManagedQuestion((await call<{ question: unknown }>("GET", path + "/managed")).question);
            if (!question.organization) return die(t("This computer is managed, but its organization cannot be read. Check BRAAVO_ACP_MANAGED and managed.json. Nothing was approved."));
            const { managedLines } = await import("./forge/approval-inspect");
            console.error(managedLines(question).join("\n"));
            requireConfirmation(flags, t("approve this action for your organization"));
            requireAuth(cfg);
            // Everything that would make a signature useless is checked first: the platform keeps a receipt of each one.
            // The registry key may have been replaced: the daemon reads the change from disk before it checks.
            const market = await import("./daemon/skill-market");
            await market.syncKeyRotation(`${CONFIG_DIR}/skills`, () => market.fetchKeyRotation(p => apiFetch(p, { cfg, auth: false, raw: true })));
            if (!market.builtinPin()) return die(t("This version has no registry key, so nothing can be approved on a managed computer."), EXIT.VERIFICATION_FAILED);
            const me = await apiFetch("/users/me", { cfg });
            if (me.tenant?.id !== question.organization) return die(t("You are signed in to another organization than the one that manages this computer ({0}). Nothing was approved.", question.organization));
            const signed = await apiFetch("/approvals/managed/sign", { cfg, method: "POST", body: { requestId: question.id, actionHash: managed.managedActionHash(question.action), challenge: question.challenge } }).catch((error: unknown) => {
              const status = error instanceof ApiError ? error.status : 0;
              if (status === 403) return die(t("Only an administrator of the organization can approve. Sign in as one and try again."));
              if (status === 404 || status === 503) return die(t("The platform does not sign approvals at the moment. Nothing was approved."));
              throw error;
            });
            if (!managed.verifyManagedDecision(question, signed, market.builtinPin())) return die(t("The signed answer does not fit this question, this organization or the registry key of this version. Nothing was approved."), EXIT.VERIFICATION_FAILED);
            return call<Decided>("POST", path, { decision: "allow", signedDecision: signed.signedDecision, signature: signed.signature });
          });
        emit(flags, approval, () => t("Approval {0}: {1}", approval.title, statusText(approval.status)));
        return;
      }
      if (sub === "hire") {
        const result = await call<any>("POST", `/companies/${companyId}/hire`, await hireBody());
        emit(flags, result, () => reportHire(result));
        return;
      }
      const p = await call<any>("GET", `/companies/${companyId}/panel`);
      const findAgent = (key: string) => p.agents.find((a: any) => a.id === key || a.role === key || a.name.toLowerCase() === key.toLowerCase());
      const findRoutine = (key: string) => p.routines.find((r: any) => r.id === key || r.name.toLowerCase() === key.toLowerCase());
      if (sub === "show") {
        emit(flags, p, () => {
          const byId = new Map(p.agents.map((a: any) => [a.id, a]));
          const pct = (r: number | null) => (r === null || r === undefined ? "" : ` (${Math.round(r * 100)}%)`);
          const budget = p.company.monthlyBudgetUsd !== null ? ` / $${p.company.monthlyBudgetUsd.toFixed(2)}${pct(p.month.budgetRatio)}` : "";
          const out = [`${p.company.name} · ${t("{0} agents", p.agents.length)} · $${p.month.usd.toFixed(2)}${budget} · ${tokens(p.month.inputTokens)}/${tokens(p.month.outputTokens)} tokens`];
          if (p.month.unpricedCalls) out.push(t("{0} calls on unpriced models (set prices in ~/.braavo/prices.json)", p.month.unpricedCalls));
          const walk = (nodes: any[], prefix: string) => nodes.forEach((n, i) => {
            const a: any = byId.get(n.id); const lastNode = i === nodes.length - 1;
            // An agent in error has no usable model yet (K3: nothing is defaulted); its stored model is only a placeholder.
            const model = a.status === "error" ? "— (braavo setup)" : `${a.provider}/${a.model}`;
            const spend = a.budgetUsdMonthly !== null ? ` · $${a.month.usd.toFixed(2)}/$${a.budgetUsdMonthly.toFixed(2)}${pct(a.budgetRatio)}` : a.month.usd ? ` · $${a.month.usd.toFixed(2)}` : "";
            out.push(`${prefix}${lastNode ? "└─" : "├─"} ${a.name}  ${model} · ${a.effort ?? "default"} · ${a.status}${a.month.runs ? ` · ${a.month.runs}×` : ""}${spend}`);
            walk(n.children, `${prefix}${lastNode ? "   " : "│  "}`);
          });
          walk(p.tree, "");
          if (p.routines.length) {
            out.push("", t("Routines"));
            for (const r of p.routines) out.push(`  ${r.name} · ${(byId.get(r.agentId) as any)?.name ?? "?"} · ${t("next")} ${when(r.nextFireAt)}${r.last ? ` · ${t("last")} ${r.last.outcome}${r.last.note ? ` (${String(r.last.note).slice(0, 80)})` : ""}` : ""}`);
          }
          if (p.tasks && p.tasks.open + p.tasks.running + p.tasks.done + p.tasks.failed > 0) {
            out.push("", `${t("Tasks")} · ${p.tasks.open} open · ${p.tasks.running} running · ${p.tasks.done} done · ${p.tasks.failed} failed`);
            for (const tk of p.tasks.recent.slice(0, 5)) out.push(`  ${tk.id.slice(0, 11)}  ${tk.status.padEnd(9)} ${String(tk.title).slice(0, 60)}${tk.note ? ` · ${String(tk.note).slice(0, 60)}` : ""}`);
          }
          if (p.activity.length) {
            out.push("", t("Recent activity"));
            for (const a of p.activity.slice(0, 8)) out.push(`  ${when(a.at)}  ${a.verb}  ${a.summary}`);
          }
          return out.join("\n");
        });
        return;
      }
      if (sub === "set") {
        const agent = positionals[1] ? findAgent(positionals[1]) : undefined;
        if (!agent) die(t("Agent or routine not found: {0}", positionals[1] ?? ""));
        const body: Record<string, unknown> = {};
        const m = flag(flags, "model");
        if (m) { const parsed = parseModelFlag(m); if (!parsed) usage(companyUsage); Object.assign(body, parsed); }
        const effort = flag(flags, "effort");
        if (effort) body.effort = effort === "default" ? null : effort;
        if (has(flags, "pause")) body.status = "paused";
        if (has(flags, "resume")) body.status = "idle";
        const skillList = flag(flags, "skills");
        if (skillList !== undefined) {
          // Plan 5.3: replace the agent's skills (comma list, or none).
          const names = skillList === "none" ? [] : skillList.split(",").map(x => x.trim()).filter(Boolean);
          const { skills } = await call<{ skills: string[] }>("PUT", `/agents/${agent.id}/skills`, { skills: names });
          if (!Object.keys(body).length && flag(flags, "budget") === undefined) {
            emit(flags, { agent: agent.id, skills }, () => t("Agent updated: {0}", `${agent.name} · skills: ${skills.join(", ") || "—"}`));
            return;
          }
        }
        const workdirFlag = flag(flags, "workdir");
        if (workdirFlag !== undefined) { const { resolve } = await import("node:path"); body.workdir = resolve(workdirFlag); }
        const approvalsFlag = flag(flags, "approvals");
        if (approvalsFlag !== undefined) body.approvalPolicy = approvalsFlag;
        const agentBudget = flag(flags, "budget");
        if (agentBudget !== undefined) {
          const v = agentBudget === "none" ? null : Number(agentBudget);
          if (v !== null && (!Number.isFinite(v) || v < 0)) usage(companyUsage);
          body.budgetUsdMonthly = v;
        }
        const { agent: updated } = await call<{ agent: any }>("PATCH", `/agents/${agent.id}`, body);
        emit(flags, updated, () => t("Agent updated: {0}", `${updated.name} · ${updated.provider}/${updated.model} · ${updated.effort ?? "default"} · ${updated.status}`));
        return;
      }
      if (sub === "watch") {
        const name = positionals.slice(1).join(" ").trim();
        const urls = await urlList(flag(flags, "urls"));
        const analyst = p.agents.find((a: any) => a.role === "market-analyst");
        if (!name || !urls.length) usage(companyUsage);
        if (!analyst) die(t("Agent or routine not found: {0}", "market-analyst"));
        const every = flag(flags, "every") ?? "6h";
        const hours = /^(\d{1,3})h$/.exec(every)?.[1];
        if (!hours) usage(companyUsage);
        const { routine } = await call<{ routine: any }>("POST", `/companies/${companyId}/routines`, {
          agentId: analyst.id, name, prompt: "Summarise what changed on the watched pages and record new prices and plans.",
          rrule: `FREQ=HOURLY;INTERVAL=${hours}`, timezone: tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          preflight: { type: "web", urls, notify: ["price", "plans", "promo", "release"] }, delivery: "silent-unless-change",
        });
        emit(flags, routine, () => `${routine.name} · ${urls.length} URL · ${t("next")} ${when(routine.next_fire_at)}`);
        return;
      }
      if (sub === "run") {
        const routine = positionals[1] ? findRoutine(positionals.slice(1).join(" ")) : undefined;
        if (!routine) die(t("Agent or routine not found: {0}", positionals.slice(1).join(" ")));
        const result = await call<{ outcome: string; note?: string }>("POST", `/routines/${routine.id}/run`);
        emit(flags, result, () => `${routine.name}: ${result.outcome}${result.note ? ` · ${result.note}` : ""}`);
        return;
      }
      if (sub === "budget") {
        // Plan 2.9: company monthly budget in USD; 80% warns, 100% pauses every agent.
        const raw = positionals[1];
        if (!raw) usage(companyUsage);
        const v = raw === "none" ? null : Number(raw);
        if (v !== null && (!Number.isFinite(v) || v < 0)) usage(companyUsage);
        const { company } = await call<{ company: any }>("PATCH", `/companies/${companyId}`, { monthlyBudgetUsd: v });
        emit(flags, company, () => t("Budget set: {0}", v === null ? "—" : `$${v.toFixed(2)}/month`));
        return;
      }
      if (sub === "usage") {
        // EK2-02 d: which provider calls the platform has confirmed; the daemon must run with BRAAVO_USAGE_REPORTS=1.
        const action = positionals[1] ?? "status";
        if (!["status", "link", "retry"].includes(action) || (action === "link" && !positionals[2])) usage(companyUsage);
        type Status = ReturnType<InstanceType<typeof import("./daemon/usage-outbox").UsageOutbox>["status"]>;
        const s = action === "link" ? await call<Status>("POST", `/companies/${companyId}/usage-reports`, { platformCompanyId: positionals[2] })
          : action === "retry" ? await call<Status>("POST", `/companies/${companyId}/usage-retry`)
          : await call<Status>("GET", `/companies/${companyId}/usage-reports`);
        emit(flags, s, () => [
          t("Usage reports: {0} reported · {1} not reported", s.reported, s.notReported),
          ...(s.platformCompanyId ? [t("Reports go to platform company {0}", s.platformCompanyId)] : []),
          ...s.list.map(r => `${r.startedAt}  ${r.provider}/${r.model} · ${t(r.reason)}`),
        ].join("\n"));
        return;
      }
      if (sub === "task") {
        // Plan 2.3: one-off work for one agent; the daemon runs open tasks one at a time.
        const action = positionals[1] ?? "list";
        const taskLine = (tk: any) => `${tk.id.slice(0, 11)}  ${String(tk.status).padEnd(9)} ${String(tk.title).slice(0, 70)}${tk.assignee_agent_id ? ` · ${(p.agents.find((a: any) => a.id === tk.assignee_agent_id) as any)?.name ?? "?"}` : ""}${tk.note ? ` · ${String(tk.note).slice(0, 80)}` : ""}`;
        const findTask = async (ref: string | undefined) => {
          if (!ref) usage(companyUsage);
          const { tasks } = await call<{ tasks: any[] }>("GET", `/companies/${companyId}/tasks`);
          const hit = tasks.find(tk => tk.id === ref || tk.id.startsWith(ref!));
          if (!hit) die(t("Agent or routine not found: {0}", ref!));
          return hit;
        };
        if (action === "add") {
          const title = positionals.slice(2).join(" ").trim();
          if (!title) usage(companyUsage);
          const priority = flag(flags, "priority");
          const { task } = await call<{ task: any }>("POST", `/companies/${companyId}/tasks`, {
            title, body: flag(flags, "body"), assignee: flag(flags, "agent") ?? null, ...(priority !== undefined ? { priority: Number(priority) } : {}),
          });
          emit(flags, task, () => t("Task added: {0}", taskLine(task)));
          return;
        }
        if (action === "list") {
          const status = flag(flags, "status");
          const { tasks } = await call<{ tasks: any[] }>("GET", `/companies/${companyId}/tasks${status ? `?status=${encodeURIComponent(status.toUpperCase())}` : ""}`);
          emit(flags, { tasks }, () => (tasks.length ? tasks.map(taskLine).join("\n") : t("No tasks yet.")));
          return;
        }
        if (action === "show") {
          const tk = await findTask(positionals[2]);
          // Plan 3.1: a CLI employee's run leaves structured events (tool calls, diffs, approvals, plan).
          const { events } = await call<{ events: Array<{ kind: string; data: any }> }>("GET", `/tasks/${tk.id}/events`);
          const eventLine = (e: { kind: string; data: any }) => {
            const d = e.data ?? {};
            switch (e.kind) {
              case "tool_call": return `  ▸ ${d.tool} · ${d.title}${d.paths?.length ? ` · ${d.paths.join(", ")}` : ""}`;
              case "tool_update": return d.status === "completed" || d.status === "failed" ? `    ${d.status}${d.text ? ` · ${String(d.text).split("\n")[0].slice(0, 100)}` : ""}` : "";
              case "diff": return `  ± ${d.path} (${d.oldText === null ? "new" : `${String(d.oldText).split("\n").length}→${String(d.newText).split("\n").length} lines`})`;
              case "permission": return `  ${d.decision === "allow" ? "✓" : "✗"} ${d.tool} · ${d.title} (${d.source ?? d.by})`;
              case "plan": return `  plan: ${(d.entries ?? []).map((x: any) => `${x.status === "completed" ? "✓" : "·"} ${x.content}`).join(" | ").slice(0, 300)}`;
              default: return "";
            }
          };
          emit(flags, { ...tk, events }, () => [taskLine(tk), tk.body ? `\n${tk.body}` : "", ...(events.length ? ["", ...events.map(eventLine).filter(Boolean)] : []), tk.result ? `\n${tk.result}` : ""].filter(Boolean).join("\n"));
          return;
        }
        if (action === "run") {
          const tk = await findTask(positionals[2]);
          const result = await call<{ outcome: string; note?: string; task: any }>("POST", `/tasks/${tk.id}/run`);
          emit(flags, result, () => `${taskLine(result.task)}${result.task.result ? `\n\n${result.task.result}` : ""}`);
          return;
        }
        if (action === "cancel" || action === "reopen") {
          const tk = await findTask(positionals[2]);
          const { task } = await call<{ task: any }>("PATCH", `/tasks/${tk.id}`, { status: action === "cancel" ? "CANCELLED" : "OPEN" });
          emit(flags, task, () => taskLine(task));
          return;
        }
        usage(companyUsage);
        return;
      }
      if (sub === "prices") {
        // FK-13: competitor price history recorded by the watch routines.
        const { prices } = await call<{ prices: Array<{ subject: string; value: string; valid_from: string; valid_to: string | null }> }>("GET", `/companies/${companyId}/prices${flag(flags, "url") ? `?url=${encodeURIComponent(flag(flags, "url")!)}` : ""}`);
        emit(flags, { prices }, () => {
          if (!prices.length) return t("No findings yet.");
          const out: string[] = []; let last = "";
          for (const f of prices) { if (f.subject !== last) { out.push(f.subject); last = f.subject; } out.push(`  ${when(f.valid_from)} → ${f.valid_to ? when(f.valid_to) : "…"}  ${f.value}`); }
          return out.join("\n");
        });
        return;
      }
      if (sub === "findings") {
        const { existsSync, readFileSync } = await import("node:fs");
        const { join } = await import("node:path");
        const role = flag(flags, "role") ?? "market-analyst";
        const file = join(CONFIG_DIR, "memory", companyId, "findings", `${role}.md`);
        const text = existsSync(file) ? readFileSync(file, "utf8") : "";
        emit(flags, { file, text }, () => (text.trim() ? text.trim().split("\n").slice(-60).join("\n") : t("No findings yet.")));
        return;
      }
      if (sub === "memory") {
        // Plan 4.1–4.3: markdown notes under ~/.braavo/memory/<company> (git-versioned, searchable).
        const action = positionals[1] ?? "list";
        const base = `/companies/${companyId}/memory`;
        if (action === "list") {
          const r = await call<{ docs: Array<{ path: string; scope: string; bytes: number; updatedAt: string }>; agents: Array<{ name: string; core: string }> }>("GET", base);
          emit(flags, r, () => r.docs.length
            ? [t("Memory: {0}", `${CONFIG_DIR}/memory/${companyId}`), ...r.docs.map(d => `${d.path.padEnd(40)} ${d.scope.padEnd(24)} ${when(d.updatedAt)}`)].join("\n")
            : t("No notes yet. Start with: braavo company memory edit company.md --text <text>|@file"));
          return;
        }
        if (action === "embed") {
          // embed <ollama-model> | off — optional meaning search; keyword search stays when off or unreachable.
          const model = positionals[2];
          if (!model) usage(companyUsage);
          const { saveVectorSettings, loadVectorSettings } = await import("./daemon/vectors");
          const file = `${CONFIG_DIR}/memory-settings.json`;
          const settings = { ...loadVectorSettings(file), embedModel: model === "off" ? null : model! };
          saveVectorSettings(file, settings);
          emit(flags, settings, () => settings.embedModel ? t("Meaning search with {0}; keyword search is used while it is unavailable.", settings.embedModel) : t("Meaning search is off; memory search uses keywords."));
          return;
        }
        if (action === "search") {
          const q = positionals.slice(2).join(" ");
          if (!q) usage(companyUsage);
          const scope = flag(flags, "scope");
          const r = await call<{ hits: Array<{ path: string; heading: string; snippet: string }>; mode: string; note?: string }>("GET", `${base}?${new URLSearchParams({ q, ...(scope ? { scope } : {}) })}`);
          emit(flags, r, () => [...(r.hits.length ? r.hits.map(h => `${h.path}${h.heading ? ` · ${h.heading}` : ""}\n  ${h.snippet.replace(/\s+/g, " ")}`) : [t("No matches.")]), ...(r.note ? [r.note] : [])].join("\n"));
          return;
        }
        if (action === "cat") {
          const path = positionals[2];
          if (!path) usage(companyUsage);
          const r = await call<{ path: string; content: string }>("GET", `${base}?${new URLSearchParams({ path })}`);
          emit(flags, r, () => r.content.trimEnd());
          return;
        }
        if (action === "edit" || action === "core") {
          // edit <path> --text <text>|@file · core <agent> --text <text>|@file (the agent's core note, ≤2000 chars)
          let path = positionals[2];
          if (!path) usage(companyUsage);
          if (action === "core") {
            const r = await call<{ agents: Array<{ id: string; name: string; core: string }> }>("GET", base);
            const agent = r.agents.find(a => a.id === path || a.name.toLowerCase() === path!.toLowerCase() || a.core === `agents/${path}/core.md`);
            if (!agent) die(t("Agent or routine not found: {0}", path));
            path = agent!.core;
          }
          const raw = flag(flags, "text");
          if (raw === undefined) usage(companyUsage);
          let content = raw!;
          if (content.startsWith("@")) { const { readFileSync } = await import("node:fs"); content = readFileSync(content.slice(1), "utf8"); }
          const r = await call<{ doc: { path: string; bytes: number } }>("PUT", base, { path, content });
          emit(flags, r, () => t("Saved {0} ({1} bytes)", r.doc.path, r.doc.bytes));
          return;
        }
        usage(companyUsage);
      }
      usage(companyUsage);
      return;
    }

    case "chat": {
      // Multi-turn, streamed chat on the local daemon (plan 1.2; docs/DAEMON-CHAT.md). The daemon
      // holds the history and the user's own keys; this process only reads its loopback token.
      const paths = daemonPaths();
      const live = runningDaemon(paths);
      if (!live) die(t("The daemon is not running. Start it: braavo daemon start"));
      const { DaemonClient, DaemonRequestError, parseModelFlag } = await import("./forge/daemon-client");
      const client = new DaemonClient({ port: live!.port, token: ensureToken(paths) });
      const sub = positionals[0];
      const when = (iso: string) => iso.slice(0, 16).replace("T", " ");
      if (sub === "list") {
        const { conversations } = await client.json<{ conversations: any[] }>("GET", "/conversations?limit=50");
        emit(flags, { conversations }, () => conversations.length
          ? conversations.map(c => `${c.id}  ${when(c.updatedAt)}  ${c.provider ?? "-"}/${c.model ?? "-"}  ${c.title || "—"}`).join("\n")
          : t("No conversations yet."));
        return;
      }
      if (sub === "show") {
        const id = positionals[1];
        if (!id) usage("usage: braavo chat show <conversationId> [--json]");
        const data = await client.json<{ conversation: any; messages: any[] }>("GET", `/conversations/${encodeURIComponent(id)}`);
        emit(flags, data, () => [`${data.conversation.title || data.conversation.id} · ${data.conversation.provider}/${data.conversation.model}`,
          ...data.messages.map(m => `\n${m.role === "user" ? "›" : "‹"} ${m.content}`)].join("\n"));
        return;
      }
      if (sub === "export") {
        const id = positionals[1];
        const format = flag(flags, "format") ?? "md";
        if (!id || (format !== "md" && format !== "json")) usage("usage: braavo chat export <conversationId> [--format md|json] [--out <file>]");
        const body = await client.text(`/conversations/${encodeURIComponent(id)}/export?format=${format}`);
        const out = flag(flags, "out");
        if (out) { const { writeFileSync } = await import("node:fs"); writeFileSync(out, body, { mode: 0o600 }); console.error(out); }
        else process.stdout.write(body);
        return;
      }
      if (sub === "search") {
        const q = positionals.slice(1).join(" ");
        if (!q) usage("usage: braavo chat search <text> [--json]");
        const { results } = await client.json<{ results: any[] }>("GET", `/search?q=${encodeURIComponent(q)}`);
        emit(flags, { results }, () => results.length ? results.map(r => `${r.conversationId}  ${when(r.at)}  ${r.role}: ${r.snippet}`).join("\n") : t("No matches."));
        return;
      }

      const modelFlag = flag(flags, "model");
      let chosen = modelFlag ? parseModelFlag(modelFlag) : undefined;
      if (modelFlag && !chosen) usage("usage: braavo chat [<message>] [--model PROVIDER/model] [--effort low|medium|high] [--continue <conversationId>|last]");
      const effort = flag(flags, "effort");
      let conversationId = flag(flags, "continue");
      if (conversationId === "last") conversationId = (await client.json<{ conversations: any[] }>("GET", "/conversations?limit=1")).conversations[0]?.id;
      const newConversation = async (): Promise<string> => {
        let model = chosen;
        if (!model) {
          const { suggestions } = await client.json<{ suggestions: Record<string, { status: string; provider?: string; model?: string }> }>("GET", "/models");
          const mid = suggestions.mid;
          if (mid?.status !== "ok") die(t("No usable model. Add a key (braavo keys add <provider>) or pull a local model."));
          model = { provider: mid.provider!, model: mid.model! };
        }
        return (await client.json<{ conversation: { id: string } }>("POST", "/conversations", { ...model, ...(effort ? { effort } : {}) })).conversation.id;
      };
      if (conversationId && (chosen || effort)) await client.json("PATCH", `/conversations/${encodeURIComponent(conversationId)}`, { ...(chosen ?? {}), ...(effort ? { effort } : {}) });

      // Plan 5.9: --speak (or /speak in the prompt) reads each answer aloud with the system voice.
      const { speak, speechCommand } = await import("./forge/speak");
      let speaking = has(flags, "speak");
      const voiceCommand = () => {
        const c = speechCommand();
        if (!c) { console.error(t("Speech is not available on this system (needs say, spd-say, espeak or PowerShell).")); speaking = false; }
        return c;
      };
      if (speaking) voiceCommand();
      const send = async (content: string): Promise<void> => {
        conversationId ??= await newConversation();
        const controller = new AbortController();
        const onInt = () => controller.abort();
        process.once("SIGINT", onInt);
        let ended = false;
        let replyUsage: { inputTokens: number; outputTokens: number } | undefined;
        let answer = "";
        try {
          await client.turn(conversationId, content, ev => {
            if (ended) return;
            if (ev.type === "usage") replyUsage = ev;
            else if (ev.type === "delta") { answer += ev.text; process.stdout.write(ev.text); }
            else if (ev.type === "error") process.stderr.write(`\n${ev.error}\n`);
            else if (ev.type === "done") { ended = true; process.stdout.write(ev.stopReason === "aborted" ? ` ${t("(stopped)")}\n` : "\n"); }
          }, controller.signal);
          if (!has(flags, "quiet")) console.error(chatUsage(getLocale(), ended ? replyUsage : undefined));
          if (speaking && answer.trim() && !controller.signal.aborted) await speak(answer, { command: speechCommand(), signal: controller.signal });
        } catch (error) {
          if (controller.signal.aborted) { if (!ended) process.stdout.write(` ${t("(stopped)")}\n`); return; }
          if (error instanceof DaemonRequestError) die(error.message);
          throw error;
        } finally {
          process.removeListener("SIGINT", onInt);
        }
      };

      const message = positionals.join(" ");
      if (message) { await send(message); if (!has(flags, "quiet")) console.error(`[${conversationId}]`); return; }
      if (!process.stdin.isTTY) {
        let piped = "";
        for await (const chunk of process.stdin) piped += chunk;
        if (!piped.trim()) usage("usage: braavo chat [<message>] [--model PROVIDER/model] [--effort low|medium|high] [--continue <conversationId>|last]");
        await send(piped);
        return;
      }
      const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "› " });
      console.log(t("Chat on your computer · /new, /exit"));
      console.log(t("/speak reads answers aloud; dictate with your system's dictation (macOS: press Fn twice)."));
      rl.prompt();
      for await (const line of rl) {
        const text = line.trim();
        if (text === "/exit") break;
        if (text === "/new") { conversationId = undefined; rl.prompt(); continue; }
        if (text === "/speak" || text === "/speak on" || text === "/speak off") {
          speaking = text !== "/speak off" && (text === "/speak on" || !speaking) && Boolean(voiceCommand());
          console.error(speaking ? "/speak on" : "/speak off");
          rl.prompt(); continue;
        }
        // FK-4: the same slash commands the phone and desktop chat understand.
        const slashModel = /^\/model\s+(\S+)$/.exec(text);
        if (slashModel) {
          const m = parseModelFlag(slashModel[1]);
          if (!m) console.error("/model PROVIDER/model");
          else if (conversationId) { try { await client.json("PATCH", `/conversations/${encodeURIComponent(conversationId)}`, m); console.error(`${m.provider}/${m.model}`); } catch (e) { console.error((e as Error).message); } }
          else { chosen = m; console.error(`${m.provider}/${m.model}`); }
          rl.prompt(); continue;
        }
        if (text === "/export" || text.startsWith("/export ")) {
          if (conversationId) process.stdout.write(await client.text(`/conversations/${encodeURIComponent(conversationId)}/export?format=${text.endsWith("json") ? "json" : "md"}`));
          rl.prompt(); continue;
        }
        if (text) { rl.pause(); await send(text); rl.resume(); }
        rl.prompt();
      }
      rl.close();
      return;
    }

    case "daemon": {
      // Local daemon (AI company runtime): loopback API + scheduler. `run` stays in the
      // foreground (desktop sidecar, launchd/systemd); `start` detaches it.
      const paths = daemonPaths();
      const sub = positionals[0];
      const version = (require("../package.json") as { version: string }).version;
      if (sub === "run") {
        if (runningDaemon(paths)) die(t("Daemon running · pid {0} · port {1}", runningDaemon(paths)!.pid, runningDaemon(paths)!.port));
        const { DaemonStore } = await import("./daemon/store");
        const { Daemon } = await import("./daemon/server");
        const { runRoutine } = await import("./daemon/runner");
        process.umask(0o077); // every file the daemon creates (db, WAL, logs) is owner-only
        const token = ensureToken(paths);
        const store = new DaemonStore(paths.db);
        if (flags["migration-report"] === true) console.error(JSON.stringify({ localSchema: store.migrationReport }));
        // Due routines call their agent's model with the local BYOK key (never logged or stored).
        const keys = makeKeyStore();
        const { ChatService } = await import("./daemon/chat");
        const { CompanyMemory } = await import("./daemon/memory");
        const vectors = await import("./daemon/vectors");
        // Plan 4.3: meaning search only when the user named an embedding model (memory-settings.json).
        const memory = new CompanyMemory(`${CONFIG_DIR}/memory`, store, {
          embedder: () => {
            const s = vectors.loadVectorSettings(`${CONFIG_DIR}/memory-settings.json`);
            return s.embedModel ? vectors.ollamaEmbedder(s.embedModel, { host: s.ollamaHost }) : null;
          },
        });
        // The person's own prices come first: a cost row keeps the price it is written with.
        const { loadPriceOverrides } = await import("./daemon/pricing");
        store.priceOverrides = loadPriceOverrides(`${CONFIG_DIR}/prices.json`);
        // Goals of the program before this one: nothing runs them any more. Asked again, for two starts at the same moment.
        const { parkCutGoals } = await import("./daemon/ledger");
        const other = runningDaemon(paths);
        if (other) die(t("Daemon running · pid {0} · port {1}", other.pid, other.port));
        parkCutGoals(store, memory);
        const { parkCutTasks } = await import("./daemon/tasks");
        parkCutTasks(store);
        const { SkillRegistry } = await import("./daemon/skills");
        const { releaseRevoked } = await import("./daemon/skill-market");
        const skills = new SkillRegistry(`${CONFIG_DIR}/skills`, `${CONFIG_DIR}/skills.json`, r => releaseRevoked(`${CONFIG_DIR}/skills`, r));
        const browse = await import("./daemon/browse");
        const policyFile = `${CONFIG_DIR}/browser.json`;
        const browser = {
          policy: () => browse.loadPolicy(policyFile),
          setPolicy: (p: { allow: string[]; deny: string[] }) => browse.savePolicy(policyFile, p),
          read: (url: string) => browse.readPage(url, browse.loadPolicy(policyFile)),
        };
        let daemon: InstanceType<typeof Daemon> | undefined;
        // BRA-231: hard Stop. Runs register here; the persistent gate (store.stoppedAt) is checked at the same moment they register.
        const { RunRegistry, stopAuditText } = await import("./daemon/runs");
        const runs = new RunRegistry(() => store.stoppedAt() !== null);
        // EK2-02 d: one usage report per customer-key call, only with BRAAVO_USAGE_REPORTS=1 (docs/usage-reports.md).
        const { UsageOutbox, accountOf, usageReportsEnabled } = await import("./daemon/usage-outbox");
        let outbox: InstanceType<typeof UsageOutbox> | undefined;
        // An unusable reports file must not stop the daemon's work; `company usage` then answers that reports are off.
        try { if (usageReportsEnabled()) outbox = new UsageOutbox(`${paths.dir}/usage-reports.db`); }
        catch { console.error("usage reports: file cannot be opened; calls are NOT reported"); }
        const usageFor = (companyId: string | null | undefined) => (companyId ? outbox?.forCompany(companyId) : undefined);
        // KOD-11: paid calls are also reserved on the platform, only with BRAAVO_SPEND_HOLDS=1 (docs/spend-holds.md).
        const gateFor = (await import("./daemon/spend-holds")).daemonHolds(loadConfig, companyId => outbox?.getLink(companyId));
        const chat = new ChatService(store, { runs, usageFor, gateFor, keys, keyProviders: () => keys.list().map(e => e.provider), memory, skills },
          conversationId => daemon?.emit({ type: "conversation.changed", conversationId }));
        // Findings reach the user as a macOS notification (osascript, argv only — no shell) and over the relay.
        let relayAudit: ((text: string) => void) | undefined;
        let ownerGrant: import("./daemon/server").DaemonOptions["askGrant"];
        const notifyLocal = (title: string, body: string) => {
          if (process.platform === "darwin") {
            const q = (v: string) => `"${v.slice(0, 240).replace(/[\\"]/g, m => `\\${m}`)}"`;
            void import("node:child_process").then(cp => cp.execFile("osascript", ["-e", `display notification ${q(body)} with title ${q(title)}`], () => {}));
          }
        };
        const notify = (title: string, body: string) => {
          notifyLocal(title, body);
          relayAudit?.(`${title}: ${body}`);
        };
        const { runTask } = await import("./daemon/tasks");
                // Plan 3.1: CLI employees (the user's own Claude Code / Codex / Gemini CLI over ACP) and their approval queue.
        const { ApprovalCenter, workerContext } = await import("./daemon/workers");
        const { loadAdapters } = await import("./daemon/acp");
        // RelayApprovals owns the phone notice. Mirroring the local notification
        // here would send the raw title before the approval privacy checks.
        // ENT-11: on a managed computer an employee's action needs the organization's signed yes (docs/managed-agents.md).
        const managed = (await import("./daemon/managed-decision")).managedMode(`${CONFIG_DIR}/managed.json`);
        if (managed) console.error(managed.organization ? t("Managed computer: organization {0} approves what CLI employees ask.", managed.organization)
          : t("This computer is managed, but its organization cannot be read. Check BRAAVO_ACP_MANAGED and managed.json. Nothing was approved."));
        const registry = await import("./daemon/skill-market");
        const registryKey = () => { registry.loadKeyRotation(`${CONFIG_DIR}/skills`); return registry.builtinPin(); };
        const approvals = new ApprovalCenter(store, { managed, registryKey, notify: notifyLocal, onRequest: (approvalId, companyId) => daemon?.emit({ type: "approval.requested", approvalId, companyId }) });
        const worker = {
          keys, notify, memory, approvals, runs, adapters: loadAdapters(`${CONFIG_DIR}/adapters.json`),
          context: workerContext(store, memory, skills),
          onEvent: (taskId: string, e: { kind: string }) => daemon?.emit({ type: "task.event", taskId, kind: e.kind }),
        };
        // Plan 4.5: goals run through the manager's ledger; steps go through the same task runner.
        const { runGoal } = await import("./daemon/ledger");
        const runTaskNow = (taskId: string, checkGoal: () => void) => runTask(store, taskId, { keys, usage: usageFor(store.getTask(taskId)?.company_id), gate: gateFor(store.getTask(taskId)?.company_id), notify, memory, skills, browser, worker, runs, checkGoal });
        const goals = (goalId: string, missing?: string) => runGoal(store, goalId, {
          keys, usage: usageFor(store.getGoal(goalId)?.company_id), gate: gateFor(store.getGoal(goalId)?.company_id), memory, notify, runTask: runTaskNow, runs, skills: id => store.agentSkills(id),
          onChange: id => { const g = store.getGoal(id); if (g) daemon?.emit({ type: "goal.changed", goalId: id, companyId: g.company_id }); },
        }, missing);
        // Plan 5.4: rss / web-change / folder triggers open tasks (staggered polls, folder watches).
        const { TriggerEngine } = await import("./daemon/triggers");
        // GitHub triggers: the user's token and each webhook secret live in the keychain (`braavo github login`).
        const gh = await import("./daemon/github");
        const ghFetch = fetch as unknown as import("./daemon/github").FetchLike;
        const github = {
          token: () => gh.currentToken(() => keys.get(gh.GITHUB_TOKEN_KEY), auth => keys.add(gh.GITHUB_TOKEN_KEY, JSON.stringify(auth)), gh.githubClientId(), ghFetch),
          secret: (id: string) => keys.get(gh.webhookSecretKey(id)),
          saveSecret: (id: string, secret: string) => keys.add(gh.webhookSecretKey(id), secret),
          removeSecret: (id: string) => keys.remove(gh.webhookSecretKey(id)),
          fetch: ghFetch,
        };
        // Slack triggers: the user's own Slack app over Socket Mode; tokens in the keychain (`braavo slack connect`).
        const sl = await import("./daemon/slack");
        let slackSocket: import("./daemon/slack").SlackSocket | undefined;
        const slack = {
          start: () => {
            slackSocket ??= new sl.SlackSocket({ appToken: () => keys.get(sl.SLACK_APP_KEY), fetch: ghFetch, log: line => console.error(line) }, m => { triggers.onSlack(m); });
            slackSocket.start();
          },
          stop: () => { slackSocket?.stop(); slackSocket = undefined; },
          status: () => (slackSocket ? `${slackSocket.status}${slackSocket.note ? ` (${slackSocket.note})` : ""}` : "off"),
        };
        const triggers = new TriggerEngine(store, { policy: browser.policy, isStopped: () => store.stoppedAt() !== null, notify, github, slack, onTask: (taskId, companyId) => daemon?.emit({ type: "task.changed", taskId, companyId }) });
        // A Slack-triggered task's answer goes back to its thread only after the user approves it.
        const replyToSlack = (taskId: string) => sl.replyAfterTask(taskId, {
          store, replyFor: id => triggers.slackReplyFor(id), ask: (agent, id, req) => approvals.ask(agent, id, req),
          botToken: () => keys.get(sl.SLACK_BOT_KEY), fetch: ghFetch, notify,
        });
        // EK1-06: models for other tools on this computer, only with BRAAVO_LOCAL_ADDRESS=1 (docs/local-address.md).
        const localAddress = await (await import("./daemon/gateway-setup")).openLocalAddress({
          store, runs, keys, usageFor, link: companyId => outbox?.getLink(companyId), dir: paths.dir, notify,
          onChange: companyId => daemon?.emit({ type: "company.changed", companyId }), log: line => console.error(line),
        });
        // KOD-02, OFF: coding jobs a phone message starts in the projects this computer allowed (docs/phone-code.md).
        const codeJobs = phoneCodeEnabled() && has(flags, "relay") ? new (await import("./daemon/code-jobs")).CodeJobs({
          dir: (await import("./daemon/phone-code-cli")).projectsDir(), runs, managed: !!managed, notify: notifyLocal, command: [process.execPath, process.argv[1]],
          dropCopy: async id => {
            const copies = (await import("./daemon/work-copy-cli")).copiesDir();
            return (await (await import("./daemon/work-copy")).removeWorkCopy(copies, id))?.state === "removed";
          },
        }) : undefined;
        let end!: () => void;
        const ended = new Promise<void>(resolve => { end = resolve; });
        daemon = new Daemon({
          ...(codeJobs ? { codeJobs } : {}),
          ...(localAddress ? { localAddress } : {}), localAddressClosed: !localAddress && process.env.BRAAVO_LOCAL_ADDRESS === "1", endAccess: async why => (await import("./daemon/gateway-store")).endAllAccess(paths.dir, why),
          interactiveGithub: { keys, config: cfg },
          store, token, version, chat, memory, skills, browser, approvals, runs, triggers, runGoal: goals,
          // EK2-02: finish a checked goal, or go on with what is missing (docs/goal-review.md).
          ...(process.env.BRAAVO_GOAL_FINISH === "1" ? { goalFinish: loadConfig } : {}),
          ...(outbox ? { usage: { outbox, account: () => accountOf(loadConfig()) } } : {}),
          // EK2-04: the phone link lives in this process, so `braavo executor run` asks through it.
          ...(process.env.BRAAVO_EXECUTOR === "1" ? { askGrant: async (assignmentId: string, requestId: string) =>
            ownerGrant ? ownerGrant(assignmentId, requestId) : "unavailable" as const } : {}),
          // BRA-231: the phone hears that the computer was stopped (a redacted audit line, like every other relay line).
          onStop: r => relayAudit?.(stopAuditText(r)),
          ...(process.platform === "win32" ? { onEnd: () => end() } : {}),
          runRoutine: (routineId, info) => runRoutine(store, routineId, { keys, usage: usageFor(store.getRoutine(routineId)?.company_id), gate: gateFor(store.getRoutine(routineId)?.company_id), notify, memory, skills, runs }, info.signal),
          runTask: async taskId => {
            const result = await runTask(store, taskId, { keys, usage: usageFor(store.getTask(taskId)?.company_id), gate: gateFor(store.getTask(taskId)?.company_id), notify, memory, skills, browser, worker, runs });
            void replyToSlack(taskId).catch(() => undefined);
            return result;
          },
        });
        const port = await daemon.listen(0);
        writeState(paths, { pid: process.pid, port, startedAt: new Date().toISOString(), version });
        // Plan 4.4: companies hired before consolidation existed get their nightly routine now.
        const { ensureConsolidationRoutine } = await import("./daemon/compaction");
        for (const company of store.listCompanies()) ensureConsolidationRoutine(store, company.id);
        triggers.start();
        if (outbox) {
          const reports = outbox;
          // The sign-in is read again for every report, so a login or logout counts at once. `raw` keeps the HTTP status.
          const session = () => {
            const current = loadConfig();
            const account = accountOf(current);
            return account && { ...account, send: (body: unknown) => apiFetch("/spend/usage-reports", { cfg: current, method: "POST", body, raw: true, signal: AbortSignal.timeout(10_000) }) };
          };
          setInterval(() => { void reports.flush(session).catch(() => undefined); }, 30_000).unref();
        }
        // Community skills: check the registry's signed revocation list a minute after start, then daily.
        const skillMarket = await import("./daemon/skill-market");
        skillMarket.loadKeyRotation(`${CONFIG_DIR}/skills`);
        const checkSkillRevocations = () => void skillMarket.refreshRevocations({
          skillsDir: `${CONFIG_DIR}/skills`, store, notify,
          fetchList: () => apiFetch("/skills/revocations", { cfg, auth: false }),
          fetchKeyChange: () => skillMarket.fetchKeyRotation(path => apiFetch(path, { cfg, auth: false, raw: true })),
        }).then(off => {
          // An open app shows it at once.
          if (off.length) for (const company of store.listCompanies()) daemon?.emit({ type: "company.changed", companyId: company.id });
        }).catch(() => undefined);
        setTimeout(checkSkillRevocations, 60_000).unref();
        setInterval(checkSkillRevocations, skillMarket.REVOCATIONS_MAX_AGE_MS).unref();
        daemon.startTicking();
        console.log(t("Daemon running · pid {0} · port {1}", process.pid, port));
        // Opt-in phone chat over the cloud relay (docs/DAEMON-CHAT.md §4); outbound connections only.
        let relayStop: (() => Promise<void>) | undefined;
        let endCode = async () => { await codeJobs?.close(); };
        if (has(flags, "relay")) {
          requireAuth(cfg);
          onSessionEnded(ended => { if (ended === cfg) console.error(ui.fail(`${new SessionEndedError().message}. ${t("After signing in, start the daemon again.")}`)); });
          const { RelayChat } = await import("./daemon/relay-chat");
          const { hostname } = await import("node:os");
          const { phoneCompany } = await import("./daemon/company");
          // MOB-07 relay v2, OFF by default: the same receipts and turn events as `spawn --bridge`.
          const receipts = process.env.BRAAVO_RELAY_RECEIPTS === "1";
          const relayChat = new RelayChat(chat, store, {
            receipts,
            ...(codeJobs ? { code: codeJobs } : {}),
            defaultModel: async () => {
              const mid = (await chat.models()).suggestions.mid;
              return mid.status === "ok" ? { provider: mid.provider, model: mid.model } : undefined;
            },
            company: phoneCompany(store, {
              run: (routineId, stop) => daemon!.runNow(routineId, stop), canUse: p => chat.canUse(p), memoryRoot: `${CONFIG_DIR}/memory`,
            }),
          });
          const { createRelayTransport } = await import("./forge/relay-transport");
          const { RelayBridge } = await import("./forge/relay-bridge");
          // BRA-095: one relay session per daemon, kept across restarts; a new one only when the server forgets it.
          const { RelaySessionStore, RelayCommandStore } = await import("./daemon/relay-session-store");
          const sessionStore = new RelaySessionStore(`${paths.dir}/relay-session.json`, receipts);
          const commandStore = receipts ? new RelayCommandStore(`${paths.dir}/relay-commands.json`) : undefined;
          const { readOwner } = await import("./forge/owner-prompt");
          const { sealedRelayEnabled, sealTransport } = await import("./forge/relay-sealed-transport");
          const sealed = sealedRelayEnabled();
          const plain = createRelayTransport({ cfg, owner: pairOwner ? { input: readOwner } : undefined, sealed, receipts });
          let transport = plain;
          if (sealed) {
            const wait = new AbortController();
            const stopWaiting = () => wait.abort();
            process.once("SIGTERM", stopWaiting); process.once("SIGINT", stopWaiting); void ended.then(stopWaiting);
            const options = await import("./forge/relay-sealed-setup").then(m => m.openSealedRelayWhenReachable(cfg, CONFIG_DIR, line => console.log(line),
              delayS => console.error(t("Relay unavailable; retrying in {0}s", delayS)), wait.signal)).catch((error: Error) => die(error.message));
            process.off("SIGTERM", stopWaiting); process.off("SIGINT", stopWaiting);
            if (!options || wait.signal.aborted) { await localAddress?.close(); await daemon.close(); outbox?.close(); store.close(); clearState(paths); return; }
            transport = sealTransport(plain, { ...options, receipts });
          }
          // A stored readable session is never resumed as a sealed one, nor the other way round.
          const relayScope = sealed ? `${cfg.apiUrl}#sealed` : cfg.apiUrl;
          ownerGrant = transport.askGrant;
          let showWaiting: (() => void) | undefined; // questions that still wait, for a new relay session
          const bridge = new RelayBridge(transport, relayChat.handlers(), {
            recover: true, receipts, memory: commandStore,
            onSessionId: id => { commandStore?.clear(); if (id) sessionStore.save(id, 0, relayScope); else sessionStore.clear(); },
            onCommandSeq: (id, seq) => sessionStore.save(id, seq, relayScope),
            onRegistered: () => { relayChat.registered(); showWaiting?.(); pushSnapshot(); },
          });
          relayChat.attach(bridge);
          if (codeJobs) endCode = () => relayChat.endCode(() => codeJobs.close());
          // BRA-228: CLI employees' approvals go to the phone, and its approve/reject settles only those (session-bound, once).
          const { RelayApprovals } = await import("./daemon/relay-approval");
          const relayApprovals = new RelayApprovals(approvals, bridge, !!pairOwner);
          relayChat.attachApprovals(relayApprovals);
          showWaiting = () => relayApprovals.registered();
          relayAudit = text => { void bridge.emitAudit(text.slice(0, 4000)); };
          // Opt-in panel snapshot for the phone: on start and after company changes, at most every 10 s.
          const { panel, panelSnapshot } = await import("./daemon/company");
          let snapshotTimer: NodeJS.Timeout | undefined;
          const pushSnapshot = () => {
            if (snapshotTimer) return;
            snapshotTimer = setTimeout(() => {
              snapshotTimer = undefined;
              const company = store.listCompanies()[0];
              if (company) void bridge.emitPanelSnapshot(panelSnapshot(panel(store, company.id)));
            }, 10_000);
            snapshotTimer.unref?.();
          };
          daemon.onEvent(ev => { if (ev.type === "company.changed" || ev.type === "agent.status" || ev.type === "routine.executed") pushSnapshot(); });
          pushSnapshot();
          const label = `Braavo chat · ${hostname().replace(/\.local$/, "").slice(0, 60)}`;
          let stopped = false; let retry: NodeJS.Timeout | undefined;
          const connect = async (delayS: number): Promise<void> => {
            const stored = sessionStore.load(relayScope);
            try { await bridge.start({ surface: "cli", label }, { resumeSessionId: stored?.sessionId ?? null, resumeAfterSeq: stored?.commandSeq ?? 0 }); console.log(t("Relay chat on · {0}", label)); }
            catch {
              if (stopped) return;
              console.error(t("Relay unavailable; retrying in {0}s", delayS));
              retry = setTimeout(() => { void connect(Math.min(delayS * 2, 300)); }, delayS * 1000);
            }
          };
          void connect(30).then(async () => {
            if (!pairOwner || stopped || !bridge.getSessionId()) return;
            const finished = await transport.openOwner((signal, origin) => readOwner(signal, origin + " · " + t("Password: ")), text => console.error(errorUi.fail(text)));
            if (!stopped) console.log(finished ? t("Owner session ended.") : t("Owner session unavailable. No automatic retry."));
          });
          relayStop = async () => { stopped = true; if (retry) clearTimeout(retry); await bridge.stop(); };
        }
        await new Promise<void>(resolve => {
          const stop = () => resolve();
          process.once("SIGTERM", stop); process.once("SIGINT", stop); void ended.then(stop);
        });
        daemon.endQuestions(); // while the phone can still hear of it
        await endCode();
        await relayStop?.();
        await localAddress?.close();
        await daemon.close(); outbox?.close(); store.close(); clearState(paths);
        return;
      }
      if (sub === "start") {
        const live = runningDaemon(paths);
        if (live) { emit(flags, live, () => t("Daemon running · pid {0} · port {1}", live.pid, live.port)); return; }
        // DGR-02: a database this version refuses is named here, not only in the log.
        const database = await checkLocalDatabase();
        if (database.status === "fail") die(humanDoctorCheck(database).detail);
        const { openSync, mkdirSync } = await import("node:fs");
        const { spawn } = await import("node:child_process");
        mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
        const log = openSync(paths.log, "a", 0o600);
        const child = spawn(process.execPath, [process.argv[1], "daemon", "run", ...(has(flags, "relay") ? ["--relay"] : [])], { detached: true, stdio: ["ignore", log, log] });
        child.unref();
        // Up to 15 s: a loaded machine can take several seconds to boot node and open SQLite.
        for (let i = 0; i < 150; i++) {
          const state = runningDaemon(paths);
          if (state) { emit(flags, state, () => t("Daemon running · pid {0} · port {1}", state.pid, state.port)); return; }
          await new Promise(r => setTimeout(r, 100));
        }
        die(t("Daemon did not start; see {0}", paths.log));
      }
      if (sub === "stop") {
        const live = runningDaemon(paths);
        if (!live) { emit(flags, { running: false }, () => t("Daemon is not running.")); return; }
        await askToEnd(live, paths);
        for (let i = 0; i < 150 && runningDaemon(paths); i++) await new Promise(r => setTimeout(r, 100)); // a paid call is settled first, up to 10 s
        const left = runningDaemon(paths);
        if (left?.pid === live.pid) { emit(flags, { running: true, ...left }, () => t("Daemon running · pid {0} · port {1}", left.pid, left.port)); process.exitCode = 1; return; }
        emit(flags, { running: false, pid: live.pid }, () => t("Daemon stopped."));
        return;
      }
      if (sub === "status") {
        const live = runningDaemon(paths);
        if (!live) { emit(flags, { running: false }, () => t("Daemon is not running.")); process.exitCode = EXIT.GENERAL; return; }
        let health: unknown = null;
        try {
          const res = await fetch(`http://127.0.0.1:${live.port}/v1/health`, { headers: { Authorization: `Bearer ${ensureToken(paths)}` }, signal: AbortSignal.timeout(3000) });
          health = await res.json();
        } catch { /* reported as unhealthy below */ }
        emit(flags, { running: true, ...live, health }, () => `${t("Daemon running · pid {0} · port {1}", live.pid, live.port)}${health ? "" : " · !"}`);
        return;
      }
      if (sub === "install" || sub === "uninstall") {
        // macOS LaunchAgent: start at login, restart after a crash. Other platforms run `daemon run` under their own service manager.
        if (process.platform !== "darwin") die(t("Daemon install is macOS-only for now; run `braavo daemon run` under your service manager."));
        const launchd = await import("./daemon/launchd");
        if (sub === "uninstall") {
          const removed = launchd.uninstall();
          emit(flags, { removed }, () => (removed ? t("Daemon LaunchAgent removed.") : t("Daemon LaunchAgent is not installed.")));
          return;
        }
        const { realPath } = await import("./daemon/real-place");
        const target = { node: launchd.stableNodePath(process.execPath), script: realPath(process.argv[1]), log: paths.log, relay: has(flags, "relay"), ...launchd.serviceSwitches() };
        if (has(flags, "dry-run")) {
          const plan = launchd.planInstall(target);
          emit(flags, plan, () => `${plan.path}\n\n${plan.plist}`);
          return;
        }
        // A second `daemon run` would exit non-zero and launchd would keep restarting it.
        if (runningDaemon(paths)) die(t("Stop the running daemon first: braavo daemon stop"));
        const { plist: _plist, ...plan } = launchd.install(target);
        emit(flags, plan, () => t("Daemon LaunchAgent installed: {0}", plan.path));
        return;
      }
      usage("usage: braavo daemon run [--relay] | start [--relay] | stop | status | install [--relay] [--dry-run] | uninstall [--json]");
      return;
    }

    case "approve": {
      requireAuth(cfg);
      const id = positionals[0];
      const approveUsage = "usage: braavo approve <approvalId> [--deny] [--yes [--seen <value> | --answer <text>]] | <approvalId> --advice [--json] | --list [--json]";
      if (flags.list !== undefined) { // reads only, never together with a decision
        if (flags.list !== true || positionals.length || Object.keys(flags).some(k => !["list", "json", "api", "allow-custom-host"].includes(k))) usage(approveUsage);
        const { rows, more } = await listWaiting(path => apiFetch(path, { cfg }));
        emit(flags, { approvals: rows.map(shownRow), more }, () => listText(rows, more));
        return;
      }
      if (!id) usage(approveUsage);
      // Read strictly: a word or flag this command does not know ("deny", "--reject", "--deny=true") must not end as an approval.
      if (positionals.length !== 1 || Object.keys(flags).some(k => !["deny", "yes", "seen", "answer", "reason", "approval", "advice", "json", "api", "allow-custom-host"].includes(k)) ||
          ["deny", "json", "allow-custom-host"].some(k => flags[k] !== undefined && !has(flags, k))) usage(approveUsage);
      // The value printed below a card that waits: a yes to exactly that card, never a word of its own.
      if (flags.seen !== undefined && (typeof flags.seen !== "string" || !SHOWN.test(flags.seen) || flags.yes !== true || flags.deny !== undefined || flags.advice !== undefined)) usage(approveUsage);
      if (flags.answer !== undefined && (typeof flags.answer !== "string" || !flags.answer.trim() || flags.answer.length > 4_000 || flags.yes !== true || flags.deny !== undefined || flags.seen !== undefined || flags.advice !== undefined)) usage(approveUsage);
      if (flags.advice !== undefined) { // ONY-07: reads only, never together with a decision.
        if (flags.advice !== true || flags.deny !== undefined || flags.yes !== undefined || flags.reason !== undefined) usage(approveUsage);
        const response = await apiFetch(`/approvals/${encodeURIComponent(id)}/advice`, { cfg, raw: true });
        const advice = response.status === 200 ? parseApprovalAdvice(id, response.body) : null;
        if (advice) return void emit(flags, advice, () => approvalAdviceText(advice));
        if (![200, 404, 409].includes(response.status)) throw serverError(response.status, response.body, response.statusText);
        throw new ApiError(response.status === 200 ? 502 : response.status, t("No advice is available for this approval."));
      }
      const decision = has(flags, "deny") ? "REJECTED" : "APPROVED";
      // OTO-02: a yes is only sent for an approval this command read whole. The card comes before the confirmation, so without --yes this only
      // reads. With --yes --json nobody watches: the words are in the result, and stderr stays one JSON document.
      const card = decision === "APPROVED" && flags.approval === undefined && (flags.yes === undefined || flags.yes === true)
        ? await findWaiting(id, path => apiFetch(path, { cfg })) : null;
      const denyWith = t("To deny it: {0}", `braavo approve ${id} --deny --yes`);
      // Without a seat nothing is decided: the approval stays for somebody who has one.
      const stillWaiting = (error: ApiError) => error.code === "SEAT_REQUIRED" && !flags.json ? withOutcome(error, t("The approval is still waiting.")) : error;
      const failConflict = (body: unknown): void => {
        const conflict = approvalConflict(body), open = stillOpen((body as { code?: unknown } | null)?.code);
        console.error(flags.json
          ? JSON.stringify({ status: 409, reason: conflict.reason, retryable: !!open || conflict.reason === "run_not_waiting", next: open ? "open" : conflict.reason === "only_deny" ? "deny" : "refresh" })
          : open ? errorUi.fail(`${conflict.message}\n  braavo approve ${id}`)
          : conflict.reason === "only_deny" ? errorUi.fail(`${conflict.message} ${denyWith}`)
          : conflict.reason === "run_not_waiting" ? errorUi.fail(`API 409: ${conflict.message}`)
          : errorUi.fail(`API 409: ${conflict.message} ${t("Do not resend. Refresh the approval list and check the run.")}`));
        process.exitCode = open ? EXIT.STILL_OPEN : EXIT.API;
      };
      // An approval waits until a person decides, so before a yes the server says how it stands now. An answer to a question needs no such step.
      // Null: this server has no such step for it, and everything goes as it always did.
      const opened = card?.row && card.row.type !== "INPUT" && !noYes(card.row) && (flags.yes === true || waits(card.row))
        ? await openCard(id, flags.seen ?? card.row.shown, (path, body) => apiFetch(path, { method: "POST", body, cfg, raw: true })) : null;
      if (opened && "status" in opened) {
        if (opened.status === 409) return failConflict(opened.body);
        throw stillWaiting(serverError(opened.status, opened.body, t("Nothing was sent. Read it once more and approve it again.")));
      }
      const row = opened?.card ?? card?.row;
      const quiet = !!flags.json && (flags.yes === true || !!opened);
      if (!quiet && row) console.error(cardText(row));
      // A question is answered, never approved: without the text the run would go on with no answer.
      if (row && !noYes(row) && (row.type === "INPUT") !== (flags.answer !== undefined)) {
        const command = `braavo approve ${id} --yes${row.type === "INPUT" ? " --answer <text>" : ""}`;
        console.error(flags.json ? JSON.stringify({ reason: row.type === "INPUT" ? "answer_needed" : "no_question", retryable: true, next: "approve", command, card: { ...shownRow(row), text: jsonCardText(row) } })
          : t(row.type === "INPUT" ? "This is a question. To answer it: {0}" : "This is not a question, so it takes no answer. Nothing was sent. Without one: {0}", command));
        process.exitCode = EXIT.CONFIRMATION_REQUIRED;
        return;
      }
      if (opened?.blocked) {
        const gone = isGone(opened.blocked);
        console.error(flags.json ? JSON.stringify({ reason: gone ? "gone" : "only_deny", blocked: opened.blocked, retryable: false, next: gone ? "refresh" : "deny" })
          : errorUi.fail(gone ? blockedText(opened.blocked) : `${blockedText(opened.blocked)} ${denyWith}`));
        process.exitCode = EXIT.API;
        return;
      }
      if (opened?.card.controlReview) { // a pinned control is approved with its own review, which only the other apps show
        console.error(flags.json ? JSON.stringify({ reason: "not_here", retryable: false, next: "deny" })
          : errorUi.fail(`${t("This one can only be approved on the web, the phone or the desktop. A no is possible here.")} ${denyWith}`));
        process.exitCode = EXIT.VERIFICATION_FAILED;
        return;
      }
      // A yes is for the card that stood on the screen: its value comes back with --seen. Any other card is shown first, and nothing is sent.
      const value = opened ? opened.shown : row && waits(row) && row.type !== "INPUT" ? row.shown : undefined;
      const sameCard = flags.seen === value && !opened?.changed && (!opened || !!opened.window);
      if (row && flags.seen !== undefined && typeof value !== "string") { // nothing here to compare the card that was read with
        if (!quiet) console.error(cardText(row));
        console.error(flags.json ? JSON.stringify({ reason: "changed", retryable: true, next: "approve", command: `braavo approve ${id}` })
          : errorUi.fail(`${t("This has changed. Read it again, then decide. Nothing was sent.")}\n  braavo approve ${id}`));
        process.exitCode = EXIT.CONFIRMATION_REQUIRED;
        return;
      }
      if (row && !noYes(row) && (opened || value !== undefined) && !sameCard && typeof value === "string" && SHOWN.test(value)) {
        const command = `braavo approve ${id} --yes --seen ${value}`;
        const changed = flags.seen !== undefined && (flags.seen !== value || !!opened?.changed);
        const again = flags.seen === undefined ? [] : [t(changed ? "This has changed. Read it again, then decide. Nothing was sent." : "Nothing was sent. Read it once more and approve it again.")];
        console.error(flags.json ? JSON.stringify({ reason: changed ? "changed" : "read_first", retryable: true, next: "approve", command, card: { ...shownRow(row), text: jsonCardText(row) } })
          : [...again, t("Read this. To approve exactly this: {0}", command)].join("\n"));
        process.exitCode = EXIT.CONFIRMATION_REQUIRED;
        return;
      }
      const unread = !card || card.row ? null : t(card.complete ? "This approval is not among the waiting ones. Nothing was approved." : "The waiting approvals could not be read. Nothing was approved.");
      if (unread && flags.yes === undefined) console.error(unread);
      requireConfirmation(flags, getLocale() === "en" ? `${decision === "REJECTED" ? "deny" : "approve"} approval ${id}` : t(decision === "REJECTED" ? "reject action {0}" : "approve action {0}", id));
      if (card && !card.row) {
        if (card.error) throw card.error;
        if (card.complete && (await import("./daemon/relay-approval")).looksLikeWorkerApproval(id)) throw new ApiError(404, t("This looks like a worker approval. Use: braavo company approve {0}", id));
        if (!card.complete) throw new ApiError(502, unread!);
        // Told as the server tells it to a decision: not found, or a conflict with its reason.
        const why = await whyNotWaiting(id, path => apiFetch(path, { cfg }));
        if (why === "unknown") throw new ApiError(404, unread!);
        const said = why === "expired" ? t("Approval expired.") : why === "closed" ? t("The system closed this approval.") : why === "taken_back" ? t("The program took this request back. Nobody decided it.") : why?.startsWith("gone:") ? goneText(why.slice(5)) : why ? t("Approval already decided.") : "";
        console.error(flags.json ? JSON.stringify({ status: 409, reason: why?.startsWith("gone:") ? "gone" : why ?? "not_waiting", ...(why?.startsWith("gone:") ? { gone: why.slice(5) } : {}), retryable: false, next: "refresh" }) : errorUi.fail(said ? `${said} ${unread}` : unread!));
        process.exitCode = EXIT.API;
        return;
      }
      if (row && noYes(row) && quiet) {
        console.error(JSON.stringify({ reason: "not_readable", retryable: false, next: "deny" }));
        process.exitCode = EXIT.VERIFICATION_FAILED;
        return;
      }
      if (row && noYes(row)) die(denyWith, EXIT.VERIFICATION_FAILED);
      let d;
      try {
        const response = await apiFetch(`/approvals/${id}/decide`, {
          method: "POST",
          body: { decision, reason: flag(flags, "reason") ?? "via braavo cli", ...(opened?.window ? { window: opened.window } : {}), ...(typeof flags.answer === "string" ? { note: flags.answer.trim() } : {}) },
          cfg, raw: true,
        });
        if (response.status === 409) return failConflict(response.body);
        if (response.status < 200 || response.status >= 300) {
          throw stillWaiting(serverError(response.status, response.body, response.statusText));
        }
        d = response.body;
      } catch (error) {
        // BRA-228: a CLI employee's approval ("ap_<uuid>") lives in the local daemon, not on the platform.
        // (the full id or the short reference the phone shows)
        if (error instanceof ApiError && error.status === 404 && (await import("./daemon/relay-approval")).looksLikeWorkerApproval(id)) throw new ApiError(404, t("This looks like a worker approval. Use: braavo company approve {0}", id));
        throw error;
      }
      let outcome;
      try { outcome = parseApprovalDecision(d, decision); }
      catch (error) { throw new ApiError(502, (error as Error).message); }
      const asked = card?.row ? outsideAsk(card.row) : null;
      emit(flags, { id, decision, ...(asked ? { outsideAsk: asked } : {}), result: d }, () => outcome.claimFailed
        ? `${statusText("APPROVED")}  ${id} — ${t("approval recorded; handoff incomplete")}. ${t("Check the run.")}\n${indent(reasonWords(outcome.error, outcome.errorReason))}`
        : `${statusText(decision)}  ${id}`);
      if (outcome.claimFailed) process.exitCode = EXIT.API;
      return;
    }

    case "pause": {
      requireAuth(cfg);
      const id = positionals[0];
      if (!id) usage("usage: braavo pause <runId> [--yes]");
      requireConfirmation(flags, t("pause run {0}", id));
      const d = await apiFetch(`/runs/${id}/pause`, { method: "POST", body: {}, cfg });
      emit(flags, { id, action: "pause", result: d }, () => t("Paused {0}", id));
      return;
    }

    case "stop": {
      requireAuth(cfg);
      const id = positionals[0];
      if (!id) usage("usage: braavo stop <runId> [--yes]");
      requireConfirmation(flags, t("stop run {0}", id));
      const d = await apiFetch(`/runs/${encodeURIComponent(id)}/stop`, { method: "POST", body: {}, cfg });
      if (d?.success !== true || d.status !== "CANCELLED") {
        throw new ApiError(502, t("Invalid stop response; inspect the run before retrying."));
      }
      emit(flags, { id, action: "stop", result: d }, () => t("Stopped {0}", id));
      return;
    }

    case "stop-all": {
      // ONY-05: the server's global Stop and agent locks. The server decides who may and what is in scope.
      const stops = await import("./forge/scope-stop");
      // The scope stands right after the command: `--reason release team` (its text forgotten) must not stop what it should release.
      const words = process.argv.slice(process.argv.indexOf("stop-all", 2) + 1);
      const action = positionals.every((p, i) => words[i] === p) ? stops.parseStopArgs(positionals) : undefined;
      if (!action || !stops.stopFlagsValid(flags, action)) {
        return usage("usage: braavo stop-all [list] | team|company <id>|agent <id> [--reason <text>] --yes | release team|company <id>|agent <id> --yes");
      }
      requireAuth(cfg);
      if (action.kind === "list") {
        const latches = await stops.listStops({ cfg });
        emit(flags, { latches }, () => latches.length ? latches.map(stops.latchText).join("\n") : t("No stop is on for your team, your companies or their agents."));
        return;
      }
      // On stderr: --json keeps stdout to one document.
      if (action.kind === "stop" && flags.yes !== true) console.error(t("Running work ends at its next check. Nothing new starts until the stop is released."));
      requireConfirmation(flags, stops.describeAction(action));
      if (action.kind === "release") {
        const released = await stops.releaseStop({ cfg }, action.target);
        emit(flags, { action: "release", ...action.target, released }, () => stops.releaseResultText(released));
        return;
      }
      const result = await stops.engageStop({ cfg }, action.target, flag(flags, "reason")?.trim());
      emit(flags, { action: "stop", ...action.target, ...result }, () => stops.stopResultText(result));
      if (result.failed.length) process.exitCode = EXIT.GENERAL;
      return;
    }

    case "cost": {
      requireAuth(cfg);
      const days = flag(flags, "days") ?? "30";
      const [usage, savings] = await Promise.all([
        apiFetch("/billing/usage", { cfg }),
        apiFetch(`/billing/savings?days=${encodeURIComponent(days)}`, { cfg, raw: true }),
      ]);
      const data = { usage, savings: savings?.body ?? null, days: Number(days) };
      emit(flags, data, () => {
        const lines = [t("Usage ({0})", dayText(days))];
        for (const [k, v] of Object.entries(usage ?? {})) {
          if (typeof v === "object") continue;
          lines.push(`  ${k.padEnd(24)} ${typeof v === "number" ? numberText(v) : String(v)}`);
        }
        return lines.join("\n");
      });
      return;
    }

    case "policy": {
      requireAuth(cfg);
      const sub = positionals[0];
      if (sub !== "test") usage("usage: braavo policy test [--json]");
      // "policy test" = show the governance config and current risk posture the
      // engine would apply. Read-only by construction: it must be safe to run
      // against production while deciding whether an action is allowed.
      const [config, risks] = await Promise.all([
        apiFetch("/governance/config", { cfg }),
        apiFetch("/governance/risks", { cfg, raw: true }),
      ]);
      emit(flags, { config, risks: risks?.body ?? null }, () =>
        `${t("Governance config:")}\n${JSON.stringify(config, null, 2)}`,
      );
      return;
    }

    case "audit": {
      requireAuth(cfg);
      const sub = positionals[0];
      if (sub === "evidence") {
        const runId = flag(flags, "run");
        if (!runId) usage("usage: braavo audit evidence --run <runId> [--json]");
        const report = await readEvidence(runId, part =>
          apiFetch(`/runs/${encodeURIComponent(runId)}/${part}`, { cfg }));
        emit(flags, report, () => evidenceText(report));
        if (report.status === "UNAVAILABLE") process.exitCode = 1;
        return;
      }
      if (sub !== "verify") usage("usage: braavo audit verify [--run <runId>] [--json]");
      const runId = flag(flags, "run");
      const path = runId ? `/runs/${runId}` : "/dashboard/activity";
      const d = await apiFetch(path, { cfg });
      const anchorCount = flag(flags, "anchor-count");
      const anchorGenesis = flag(flags, "anchor-genesis");
      const anchorHead = flag(flags, "anchor-head");
      const anchorParts = [anchorCount, anchorGenesis, anchorHead];
      if (anchorParts.some(Boolean) && !anchorParts.every(Boolean)) {
        usage(t("audit anchors are all-or-none: --anchor-count, --anchor-genesis, and --anchor-head"));
      }
      const parsedCount = anchorCount === undefined ? undefined : Number(anchorCount);
      if (parsedCount !== undefined && (!Number.isSafeInteger(parsedCount) || parsedCount < 1)) {
        usage(t("--anchor-count must be a positive integer"));
      }
      const anchor = parsedCount === undefined ? undefined : {
        count: parsedCount,
        genesisHash: anchorGenesis!,
        headHash: anchorHead!,
      };
      const result = verifyEvidenceChain(d, anchor);
      emit(flags, result, () =>
        result.ok
          ? t("Evidence chain OK (verified records: {0})", numberText(result.checked))
          : `${t("Evidence chain FAILED")}${result.brokenAt ? ` ${result.brokenAt}` : ""}: ${humanChainReason(result)}`,
      );
      if (!result.ok) process.exitCode = EXIT.VERIFICATION_FAILED;
      return;
    }

    case "connect": {
      requireAuth(cfg);
      if (positionals[0] === "webhook") {
        const { runWebhook } = await import("./forge/webhooks");
        return runWebhook(cfg, positionals.slice(1), flags);
      }
      const d = await apiFetch("/external-connections", { cfg });
      const list: any[] = Array.isArray(d) ? d : [];
      emit(flags, { connections: list }, () =>
        list.length
          ? list.map((c) => `${statusText(c.status).padEnd(8)}  ${String(c.platform ?? "").padEnd(7)}  ${seen(String(c.label ?? ""))}  ${seen(String(c.baseUrl ?? ""))}`).join("\n")
          : t("No connections."),
      );
      return;
    }

    case "agent": {
      requireAuth(cfg);
      const company = flag(flags, "company") ?? cfg.defaultCompany;
      if (!company) usage("usage: braavo agent --company <id>  (or set one with: braavo use <id>)");
      const d = await apiFetch(`/companies/${company}`, { cfg });
      const agents: any[] = d.agents ?? [];
      emit(flags, { companyId: company, agents }, () =>
        agents.length
          ? agents.map((a) => `${statusText(a.status).padEnd(10)}  ${a.role ?? ""}  ${a.name ?? a.id}`).join("\n")
          : t("No agents in this company."),
      );
      return;
    }

    case "session": {
      requireAuth(cfg);
      const d = await apiFetch("/relay/sessions", { cfg });
      const list: any[] = Array.isArray(d) ? d : (d?.sessions ?? []);
      emit(flags, { sessions: list }, () =>
        list.length
          ? list.map((x: any) => `${statusText(x.state ?? x.status).padEnd(10)}  ${x.id}  ${x.deviceId ?? ""}`).join("\n")
          : t("No active sessions."),
      );
      return;
    }

    case "member-key": {
      // EKP-03 b: own provider key per team. OFF unless BRAAVO_MEMBER_PROVIDER_KEYS=1; otherwise an unknown command.
      const mk = await import("./forge/member-provider-keys");
      if (!mk.memberProviderKeysEnabled()) { console.log(HELP(ui)); process.exit(EXIT.USAGE); }
      requireAuth(cfg);
      const readKey = async () => {
        if (process.stdin.isTTY) {
          // Prompt on stderr so --json keeps stdout to one document.
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          (rl as any)._writeToOutput = (str: string) => { if (str.includes("Provider key")) process.stderr.write(str); };
          return new Promise<string>(resolve => rl.question("Provider key (hidden): ", ans => { rl.close(); process.stderr.write("\n"); resolve(ans.trim()); }));
        }
        let value = "";
        process.stdin.setEncoding("utf8");
        for await (const chunk of process.stdin) { value += chunk; if (value.length > 8200) break; }
        return value.trim();
      };
      try { return await mk.runMemberKey(cfg, positionals, flags, { readKey }); }
      catch (error) {
        if (!(error instanceof mk.MemberKeyCliError)) throw error;
        die(error.message, error.kind === "usage" ? EXIT.USAGE : error.kind === "auth" ? EXIT.AUTH : error.kind === "not_found" ? EXIT.NOT_FOUND : EXIT.API);
      }
    }

    default: {
      console.log(HELP(ui));
      if (cmd && cmd !== "help" && cmd !== "--help" && cmd !== "-h") process.exit(EXIT.USAGE);
    }
  }
}

// Only run when invoked as the bin — importing this module (tests) is side-effect-free.
if (require.main === module) {
  main().catch((e) => {
    const ui = makeUi();
    const ours = (text: string) => wrapWords(text, screenWidth(process.stderr, 2));
    const outcome = outcomeOf(e), lost = outcome?.why ?? lostWords(e);
    // A program that asked for JSON may also read a refusal, so there it stays as the server wrote it.
    const json = process.argv.includes("--json");
    console.error(ui.fail(lost ? ours(lost) : e instanceof CostOfferError ? ours(`API ${e.status}: ${e.message}`)
      : e instanceof ApiError && !(e instanceof SessionEndedError) ? json || refusalWords(e) === e.message ? `API ${e.status}: ${e.message}` : ours(`API ${e.status}: ${refusalWords(e)}`)
      : e instanceof ConfirmationRequiredError ? ours(e.message) : e instanceof Error ? e.message : String(e)));
    if (outcome) console.error(ours(outcome.said).replace(/^/gm, "  "));
    // Documented exit codes (forge/exit-codes.ts) — a non-interactive caller
    // branches on these, so "1 for everything" is not a contract.
    if (e instanceof CommandInterruptedError) process.exit(EXIT.INTERRUPTED);
    if (e instanceof ConfirmationRequiredError) process.exit(e.exitCode);
    if (e instanceof SignInStoppedError) process.exit(EXIT.AUTH);
    if (e instanceof UntrustedHostError) process.exit(EXIT.UNTRUSTED_HOST);
    if (e instanceof ApiError) process.exit(e.status === 401 ? EXIT.AUTH : e.status === 404 ? EXIT.NOT_FOUND : EXIT.API);
    process.exit(EXIT.GENERAL);
  });
}
