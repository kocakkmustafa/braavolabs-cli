import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { renderCascadeLines, renderCompareLines, renderStoppedAnswer } from "../../braavo";
import { parseApprovalDecision } from "../approvalDecision";
import { ApiError, apiFetch, cascade, serverError } from "../client";
import { LOCALES, setLocale, t } from "../locale";
import { refusalRows } from "../locale-refusal";
import { paidOnceSettings } from "../paid-once";
import { reasonSentence, reasonWords, readReason, runReason, withListReasons } from "../refusal";
import { noteFate, outcomeOf, refusalWords, withRunOutcome } from "../request-words";
import { listStops } from "../scope-stop";
import { makeUi } from "../ui";

afterEach(() => { setLocale("en"); });
const ui = makeUi({ tty: false });
const small = { code: "RUN_LIMIT_TOO_SMALL", params: { limitUsd: 1, callUsd: 0.004213, leftUsd: 0.000001, neededUsd: 1.004212 } };
/** Every code of `requests/R1-REASONS.md` that has a sentence, with the values it needs. */
const CODES: Record<string, Record<string, string | number>> = {
  RUN_LIMIT_TOO_SMALL: small.params, MONTH_LIMIT_REACHED: { scope: "company" }, RUN_BUDGET_NO_ROOM: {}, JOB_BUDGET_EXHAUSTED: { limit: "usd" },
  RUN_BUDGET_EXHAUSTED: {}, ACTION_OVER_BUDGET: {}, RUN_COST_SHARE: { costUsd: 9, percent: 80, budgetUsd: 10 }, CONNECTOR_CAP_REACHED: {}, BUDGET_INVALID: {},
  SPEND_BUDGET_UNREADABLE: {}, RUN_BUDGET_UNREADABLE: {}, STOP_UNREADABLE: {}, SPEND_UNAVAILABLE: {}, OWN_KEY_NEEDED: {}, MEMBER_KEY_NEEDED: {},
  SPEND_PRICE_UNKNOWN: {}, TEAM_MODEL_DENIED: {}, SPEND_COMPANY_NEEDED: {}, SPEND_COMPANY_INACTIVE: {}, SPEND_COST_WAITING: {}, SPEND_HALTED: {},
  SCOPE_STOPPED: { scope: "tenant" }, AGENT_LOCKED: { agent: "Ada" }, STOPPED_BY_SUPPORT: {}, STEP_FAILURES: { count: 3 }, RUN_TIMED_OUT: { seconds: 60 },
  RUN_STOPPED: {}, RUN_CHANGED: {}, STEP_ATTEMPT_SUPERSEDED: {}, ACTION_NOT_RUN: {}, CALL_NOT_SENT: {}, VOICE_AGENT_DISABLED: {}, VOICE_AGENT_INACTIVE: {},
  OUTSIDE_CALL_WINDOW: {}, VOICE_CALL_LIMIT: { limit: 5 }, VOICE_QUOTA_UNREADABLE: {}, SPEND_OUTCOME_UNKNOWN: {}, SPEND_STOPPED: { scope: "run" },
  RUN_LOOP_LIMIT: { kind: "turns" }, "cost-limit-not-enforced": {}, JOB_BUDGET_OVER_AFTER_WORK: {}, RUN_BUDGET_EXHAUSTED_AFTER_ACTION: {}, STOPPED_AFTER_WORK: {},
  TEAM_RULES_UNREADABLE: {}, CONNECTOR_CAP_GONE: {}, HANDOFF_INCOMPLETE: {},
};

it("every row is written in all languages with the same places, none left in English", () => {
  const places = (s: string) => (s.match(/\{\d\}/g) ?? []).sort().join();
  for (const row of refusalRows) {
    expect(row, row[0]).toHaveLength(LOCALES.length);
    for (const text of row) expect(places(text), text).toBe(places(row[0]!));
    expect(row.slice(1), row[0]).not.toContain(row[0]);
  }
});

it.each(LOCALES)("%s: every code has a sentence without an open place", locale => {
  setLocale("en");
  const english = Object.entries(CODES).map(([code, params]) => reasonSentence({ code, params }));
  setLocale(locale);
  Object.entries(CODES).forEach(([code, params], i) => {
    const said = reasonSentence({ code, params });
    expect(said, code).toBeTruthy();
    expect(said, code).not.toMatch(/\{|undefined|NaN/);
    if (locale !== "en") expect(said, code).not.toBe(english[i]);
  });
});

it("amounts are never rounded to less than the server wrote", () => {
  expect(reasonSentence(small)).toBe("The limit of this run, $1.00, is too small. This call can cost up to $0.004213, and $0.000001 is left for it. Set the limit to at least $1.004212.");
});

it("a missing or wrong value, an unknown code and no code: the general sentence with the server's text", () => {
  const general = "The server’s message:\n  The text";
  for (const reason of [undefined, null, 7, "x", {}, { code: "NEW_ONE", params: {} }, { code: "constructor" }, { code: "RUN_LIMIT_TOO_SMALL", params: { limitUsd: 1 } },
    { code: "RUN_COST_SHARE", params: { costUsd: "9", percent: 80, budgetUsd: 10 } }, { code: "AGENT_LOCKED", params: { agent: " " } }, { code: "STEP_FAILURES", params: [3] }]) {
    expect(reasonWords("The text", reason), JSON.stringify(reason)).toBe(general);
  }
  expect(reasonWords("", { code: "NEW_ONE" })).toBe("The server gives no reason.");
  expect(reasonWords(null)).toBe("The server gives no reason.");
  expect(readReason(undefined)).toBeUndefined();
  setLocale("tr");
  expect(reasonWords("The text")).toBe("Sunucunun iletisi:\n  The text");
});

it("control characters of a server text or an agent's name do not reach the terminal", () => {
  expect(reasonWords("a\u001b[2Jb\nc")).toBe("The server’s message:\n  a [2Jb c");
  expect(reasonSentence({ code: "AGENT_LOCKED", params: { agent: "A\u001b[31m" } })).not.toContain("\u001b");
});

it("a call that may have been paid is never said to be refused or free, in any place", () => {
  for (const said of [reasonWords("x", { code: "SPEND_OUTCOME_UNKNOWN" }), refusalWords(serverError(500, { error: "Internal server error", code: "SPEND_OUTCOME_UNKNOWN", errorReason: { code: "SPEND_OUTCOME_UNKNOWN", params: {} } }))]) {
    expect(said).toContain("It may already have been charged.");
    expect(said).not.toMatch(/not sent|not run|was refused|nothing/i);
  }
});

it("a job says raise the budget only when its money is used up; the month says whose limit it is", () => {
  const job = (params: object) => reasonWords("Job budget exhausted", { code: "JOB_BUDGET_EXHAUSTED", params });
  expect(job({ limit: "usd" })).toContain("Raise the budget");
  for (const params of [{}, { limit: "time" }]) expect(job(params)).toMatch(/^A limit set for this task.*\n {2}Job budget exhausted$/);
  expect(reasonSentence({ code: "MONTH_LIMIT_REACHED", params: { scope: "company" } })).toMatch(/next month\. It is the limit of the company\.$/);
  expect(reasonSentence({ code: "MONTH_LIMIT_REACHED", params: { scope: "galaxy" } })).toMatch(/next month\.$/);
});

it("a refused request: the reason first, then the code, then the server's text; an older server keeps its words", () => {
  const stop = (reason?: object) => refusalWords(serverError(409, { error: "Global stop is engaged", code: "SCOPE_STOPPED", ...(reason ? { errorReason: reason } : {}) }));
  // An English reader: with a reason our sentence, without one the server's text as before.
  expect(stop()).toBe("Global stop is engaged");
  expect(stop({ code: "SCOPE_STOPPED", params: {} })).toBe("The global Stop is on. An admin can lift it; then try again.");
  expect(stop({ code: "AGENT_LOCKED", params: { agent: "Ada" } })).toContain("“Ada” was locked");
  expect(stop({ code: "STOPPED_BY_SUPPORT", params: {} })).toContain("stopped by support");
  // A kind of stop nobody here knows is not called the global Stop.
  expect(stop({ code: "NEW_STOP", params: {} })).toBe("The server’s message:\n  Global stop is engaged");
  setLocale("tr");
  // An older server does not say whether an earlier model was paid before the Stop: the warning, and no "then try again".
  expect(stop()).toBe("Genel Durdurma açık olduğu için devam edilmedi. Hâlâ açıksa bir yönetici kaldırabilir. Bundan önce yapılanlar ücretli olmuş olabilir.");
  for (const locale of LOCALES.filter(l => l !== "en")) {
    setLocale(locale);
    expect(stop(), locale).toContain(t("What ran before this may have cost money."));
    expect(stop(), locale).not.toBe(t("The global Stop is on. An admin can lift it; then try again."));
  }
  setLocale("tr");
  // A reached limit of an older server: whether earlier work was paid is not known, so no "then try again".
  expect(refusalWords(serverError(402, { error: "Spend limit reached", code: "SPEND_STOPPED" }))).toBe("Bir harcama limitine ulaşıldı.");
  expect(refusalWords(serverError(402, { error: "Spend limit reached", code: "SPEND_STOPPED", errorReason: { code: "SPEND_STOPPED", params: { scope: "company" } } })))
    .toBe("Bir harcama limitine ulaşıldı. Bu, şirketin limiti.");
  expect(refusalWords(serverError(409, { error: "its budget cannot be read", code: "RUN_BUDGET_UNREADABLE" }))).toBe(t("A spend limit or a stop setting could not be checked, so this did not go on. What ran before it may have cost money. Look at that before you try again later."));
  expect(refusalWords(serverError(404, { error: "Pipeline not found" }))).toBe("Sunucunun iletisi:\n  Pipeline not found");
  // A sentence of this program is not called the server's.
  expect(refusalWords(new ApiError(404, t("No advice is available for this approval.")))).toBe(t("No advice is available for this approval."));
  expect(refusalWords(serverError(502, "<html>", "Bad Gateway"))).toBe("Bad Gateway");
});

it("the reason travels with the error of a request, and the message stays the server's text for --json", async () => {
  const errorReason = { code: "OWN_KEY_NEEDED", params: {} };
  const answer = { status: 422, ok: false, statusText: "", json: async () => ({ error: "Provider spend blocked: platform-off", code: "OWN_KEY_NEEDED", errorReason }) };
  const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() };
  const fetchImpl = vi.fn(async () => answer);
  const error = await apiFetch("/x", { cfg, method: "POST", body: {}, fetchImpl }).catch((e: unknown) => e) as ApiError;
  expect(error).toMatchObject({ status: 422, message: "Provider spend blocked: platform-off", code: "OWN_KEY_NEEDED", reason: errorReason });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(refusalWords(error)).toMatch(/^This needs a provider key of your own\./);
});

it("compare names every model that gave no answer and a failed joining, with the reason", () => {
  const multiModel = { perModel: [{ model: "a", answer: "A" }], finalAnswer: "A", synthesizerError: "Provider spend blocked: halted", synthesizerErrorReason: { code: "SPEND_HALTED", params: {} },
    failed: [{ provider: "OPENAI", model: "gpt", error: "Provider spend blocked: price-unknown", errorReason: { code: "SPEND_PRICE_UNKNOWN", params: {} } },
      { provider: "GROQ", model: "m", error: "Candidate model call failed" }] };
  const out = renderCompareLines(ui, { findings: { multiModel } }).join("\n");
  expect(out).toContain("OPENAI/gpt gave no answer:\n  The price of this model is not known");
  expect(out).toContain("GROQ/m gave no answer:\n  The server’s message:\n    Candidate model call failed");
  expect(out).toContain("The answers could not be brought together:\n  Paid calls were stopped for this workspace.");
  expect(renderCompareLines(ui, { findings: { multiModel: { perModel: { a: "A" }, failed: null } } }).join("\n")).not.toContain("no answer");
});

it("a cascade says why it asked no further model, and never that a limit is reached when any spend rule can be meant", () => {
  const stop = (stoppedReason: string) => renderCascadeLines(ui, { answer: "a", stoppedReason }).at(-1);
  expect(stop("budget-cap")).toBe("  stopped: the spending check allowed no further model");
  expect(stop("new-word")).toBe("  stopped: new-word");
  setLocale("tr");
  expect(stop("max-attempts")).toBe("  durdu: deneme sayısı doldu");
});

it("the outcome of an approval keeps a reason a newer server sends", () => {
  const errorReason = { code: "RUN_STOPPED", params: {} };
  expect(parseApprovalDecision({ success: true, decision: "APPROVED", claimFailed: true, error: "x", errorReason }, "APPROVED").errorReason).toEqual(errorReason);
});

it("a run says why it ended only when it did not end well", () => {
  expect(runReason({ status: "RUNNING", error: "earlier try" })).toBeNull();
  expect(runReason({ status: "COMPLETED", error: "x" })).toBeNull();
  expect(runReason({ status: "STOPPED", error: null })).toBeNull();
  expect(runReason({ status: "FAILED", error: null })).toBe("The server gives no reason.");
  expect(runReason({ status: "STOPPED", error: "The run was stopped.", errorReason: { code: "RUN_STOPPED" } })).toBe("The run was stopped.");
});

const PAID = "What ran before this may have cost money.";

it("each new code has its own words, and none of them invites to repeat work that may have been paid", () => {
  for (const code of ["JOB_BUDGET_OVER_AFTER_WORK", "RUN_BUDGET_EXHAUSTED_AFTER_ACTION", "STOPPED_AFTER_WORK"]) {
    const said = reasonWords("Server text", { code, params: { mayHaveCost: 1 } });
    expect(said, code).toMatch(/may have cost money[\s\S]*\n {2}Server text$/);
    expect(said, code).not.toMatch(/try again|then start|was not started|not run/i);
    expect(said, code).not.toContain(PAID);
  }
  expect(reasonWords("x", { code: "TEAM_RULES_UNREADABLE" })).toMatch(/could not be checked, so this call was refused/);
  expect(reasonWords("x", { code: "CONNECTOR_CAP_GONE" })).toMatch(/switched off or has no spend cap any more/);
  expect(reasonWords("Server text", { code: "HANDOFF_INCOMPLETE" })).toMatch(/^Your decision was saved,.*before you start it again\.\n {2}Server text$/);
});

it.each(LOCALES)("%s: work before the refusal that may have cost money is said once", locale => {
  setLocale(locale);
  const before = t(PAID);
  for (const [code, params] of Object.entries(CODES)) {
    const plain = reasonSentence({ code, params })!, said = reasonSentence({ code, params: { ...params, mayHaveCost: 1 } })!;
    if (said === plain) expect(["JOB_BUDGET_EXHAUSTED", "RUN_BUDGET_EXHAUSTED", "ACTION_OVER_BUDGET", "RUN_COST_SHARE", "JOB_BUDGET_OVER_AFTER_WORK", "RUN_BUDGET_EXHAUSTED_AFTER_ACTION",
      "STOPPED_AFTER_WORK", "SPEND_BUDGET_UNREADABLE", "RUN_BUDGET_UNREADABLE", "STOP_UNREADABLE", "SPEND_UNAVAILABLE", "SPEND_OUTCOME_UNKNOWN", "RUN_LOOP_LIMIT", "cost-limit-not-enforced", "BUDGET_INVALID"]).toContain(code);
    else if (code.startsWith("SPEND_COMPANY_")) expect(said, code).toContain(before); // in front of the invitation, see below
    else expect(said, code).toBe(`${plain}${plain.endsWith("。") ? "" : " "}${before}`);
  }
  // A code nobody here knows, and one whose value is missing.
  for (const code of ["NEW_ONE", "AGENT_LOCKED"]) expect(reasonWords("raw", { code, params: { mayHaveCost: 1 } })).toMatch(new RegExp(`^${before.replace(/[.?]/g, "\\$&")}[\\s\\S]*raw$`));
});

it("a refused start with paid work before it is neither 'not started' nor 'then try again'", () => {
  const of = (code: string, params: object) => {
    const error = serverError(409, { error: "x", code: "SCOPE_STOPPED", errorReason: { code, params } });
    noteFate(error, { state: "refused", host: "h", reads: false });
    return { words: refusalWords(error), run: outcomeOf(withRunOutcome(error))!.said };
  };
  const paid = of("SCOPE_STOPPED", { mayHaveCost: 1 });
  expect(paid.words).toMatch(/may have cost money\.$/);
  expect(paid.words).not.toContain("try again");
  expect(paid.run).toMatch(/^It is not known whether the run was started/);
  for (const code of ["STOPPED_AFTER_WORK", "JOB_BUDGET_OVER_AFTER_WORK", "RUN_BUDGET_EXHAUSTED_AFTER_ACTION", "SPEND_OUTCOME_UNKNOWN"]) expect(of(code, {}).run, code).toMatch(/^It is not known/);
  expect(of("SCOPE_STOPPED", {})).toEqual({ words: "The global Stop is on. An admin can lift it; then try again.", run: "The run was not started." });
});

it("two runs with the same text can differ in their reason: each is read for itself", async () => {
  const rows = ["1", "2"].map(id => ({ id, status: "FAILED", error: "same" }));
  const listed = await withListReasons(rows, async id => ({ ...rows[Number(id) - 1], errorReason: { code: "SPEND_STOPPED", params: id === "2" ? { mayHaveCost: 1 } : {} } }));
  expect(listed.map(runReason)).toEqual(["A spending limit was reached.", `A spending limit was reached. ${PAID}`]);
});

it("the list reads every ended run, and stops at an older server or a failed read", async () => {
  const row = (id: string, error: string | null, status = "FAILED") => ({ id, status, error });
  const rows = [row("1", "A"), row("2", "A"), row("3", "B"), row("4", null), row("5", "C", "RUNNING")];
  const reasons: Record<string, object | null> = { A: { code: "RUN_STOPPED" }, B: null };
  const read = vi.fn(async (id: string) => { const found = rows.find(r => r.id === id)!; return { ...found, errorReason: reasons[found.error!] }; });
  const listed = await withListReasons(rows, read);
  expect(read.mock.calls.map(c => c[0])).toEqual(["1", "2", "3"]);
  expect(listed.map(r => (r as { errorReason?: unknown }).errorReason)).toEqual([reasons.A, reasons.A, null, undefined, undefined]);
  for (const broken of [vi.fn(async (id: string) => rows.find(r => r.id === id)), vi.fn(async () => { throw new Error("private"); })]) {
    expect(await withListReasons(rows, broken)).toEqual(rows);
    expect(broken).toHaveBeenCalledTimes(1);
  }
  const none = vi.fn();
  await withListReasons([row("1", null), row("2", "x", "COMPLETED")], none);
  expect(none).not.toHaveBeenCalled();
});

it("a lock, support or an unreadable stop of an older server is not called the global Stop", () => {
  setLocale("tr");
  for (const error of ['Agent "Ada" is locked', "Stop state could not be read", "This work was stopped by support"]) {
    expect(refusalWords(serverError(409, { error, code: "SCOPE_STOPPED" }))).toBe(`Sunucunun iletisi:\n  ${error}`);
  }
});

it("a server that knows no reason: the general sentence above its text, in English too", () => {
  expect(refusalWords(serverError(400, { error: "odd", errorReason: null }))).toBe("The server’s message:\n  odd");
  expect(refusalWords(serverError(400, { error: "odd" }))).toBe("odd");
});

it("a repeated run request is never said to have started nothing", () => {
  const said = (code: string) => {
    const error = serverError(409, { error: "x", code });
    noteFate(error, { state: "refused", host: "h", reads: false });
    return outcomeOf(withRunOutcome(error))?.said;
  };
  for (const code of ["REQUEST_RESULT_GONE", "REQUEST_OUTCOME_UNKNOWN", "REQUEST_RUNNING"]) expect(said(code)).toMatch(/^It is not known whether the run was started/);
  expect(said("SPEND_STOPPED")).toBe("The run was not started.");
});

it("a cancelled run gives no reason: its text is from an earlier try", () => {
  const old = { error: "Provider spend blocked: tenant", errorReason: { code: "SPEND_STOPPED", params: {} } };
  expect(runReason({ status: "CANCELLED", ...old })).toBeNull();
  expect(runReason({ status: "STOPPED", ...old })).toMatch(/^A spending limit was reached\.$/);
});

it("the list of stops keeps the server's text for a program that reads JSON", async () => {
  setLocale("tr");
  const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() };
  const fetchImpl = async () => ({ status: 503, ok: false, statusText: "", json: async () => ({ error: "Database down" }) });
  const text = async () => (await listStops({ cfg, fetchImpl }).catch((e: unknown) => e) as Error).message;
  expect(await text()).toMatch(/Sunucunun iletisi:\n {2}Database down$/);
  process.argv.push("--json");
  try {
    const said = await text();
    expect(said).toMatch(/ Database down$/);
    expect(said).not.toContain("Sunucunun iletisi");
  } finally { process.argv.pop(); }
});

it.each(LOCALES)("%s: the cost is said before the invitation to choose a company, and at a budget that is not valid", locale => {
  setLocale(locale);
  const invites = t("This needs an active company. Choose one, then try again."), paid = t("What ran before this may have cost money.");
  for (const code of ["SPEND_COMPANY_NEEDED", "SPEND_COMPANY_INACTIVE"]) {
    expect(reasonSentence({ code, params: {} })).toBe(invites);
    const said = reasonSentence({ code, params: { mayHaveCost: 1 } })!;
    expect(said).toContain(paid);
    expect(said).not.toContain(invites);
    expect(said.endsWith(paid)).toBe(false); // the invitation stands behind the warning
  }
  for (const params of [{}, { mayHaveCost: 1 }] as Record<string, number>[]) {
    const said = reasonSentence({ code: "BUDGET_INVALID", params })!;
    expect(said).not.toContain(paid); // it says so itself, once
    if (locale === "en") expect(said.match(/may have cost money/g)).toHaveLength(1);
  }
});

it.each(LOCALES)("%s: the answer of an earlier model that a Stop left behind is marked, with its cost, and cleaned", async locale => {
  setLocale(locale);
  paidOnceSettings.dir = mkdtempSync(join(tmpdir(), "braavo-stopped-"));
  onTestFinished(() => rmSync(paidOnceSettings.dir, { recursive: true, force: true }));
  const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID() };
  const refused = (stoppedAnswer?: unknown) => cascade(cfg, { prompt: randomUUID() }, { save: () => {}, fetchImpl: async () => ({ status: 409, ok: false, statusText: "",
    json: async () => ({ error: "Global stop is engaged", code: "SCOPE_STOPPED", errorReason: { code: "SCOPE_STOPPED", params: { mayHaveCost: 1 } }, ...(stoppedAnswer === undefined ? {} : { stoppedAnswer }) }) }) }).catch((e: unknown) => e);
  const error = await refused({ text: "First\u001b[31m line\nsecond", provider: "CEREBRAS", model: "gpt-oss-120b" });
  const lines = renderStoppedAnswer(ui, error);
  expect(lines[0]).toBe(`${t("Answer of an earlier model")} · CEREBRAS/gpt-oss-120b`);
  expect(lines[1]).toBe(t(refusalRows.find(row => row[0].startsWith("The work was stopped before a further model"))![0]));
  if (locale === "en") expect(lines[1]).toContain("may have cost money");
  expect(lines[3]).toBe("First[31m line\nsecond");
  expect(refusalWords(error as ApiError)).toContain(t("What ran before this may have cost money."));
  // An older server, odd data and every other failure add nothing.
  for (const odd of [undefined, null, "x", {}, { text: 5 }, { text: " " }]) expect(renderStoppedAnswer(ui, await refused(odd))).toEqual([]);
  expect(renderStoppedAnswer(ui, new Error("x"))).toEqual([]);
  expect(renderStoppedAnswer(ui, await refused({ text: "42" }))[0]).toBe(t("Answer of an earlier model"));
});

it("the text about a closed account is said to be the server's", async () => {
  const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: randomUUID(), refreshToken: randomUUID() };
  const fetchImpl = async (url: string) => url.endsWith("/auth/refresh")
    ? { status: 403, ok: false, statusText: "", json: async () => ({ code: "ACCOUNT_CLOSED", error: "Closed" }) }
    : { status: 401, ok: false, statusText: "", json: async () => ({ error: "Unauthorized" }) };
  setLocale("tr");
  const error = await apiFetch("/x", { cfg, fetchImpl }).catch((e: unknown) => e) as ApiError;
  expect(refusalWords(error)).toBe("Sunucunun iletisi:\n  Closed");
});
