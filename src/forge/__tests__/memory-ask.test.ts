import "../../test-support/no-real-keychain";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidateSession } from "../client";
import type { Config } from "../config";
import { catalogue, clockText, LOCALES, setLocale } from "../locale";
import { memoryAskRows } from "../locale-memory-ask";
import { renderHelp } from "../help";
import { askMemory, laterText, openAnswers, type Answers, type MemoryAskOptions } from "../memory-ask";
import { memoryAskOn, parseConsent, parseMemoryAsks, runMemoryState } from "../memory-consent";
import { makeUi } from "../ui";

/** SOH-06: a stand-in for the server, with its rules for one answer: bound to the revision that was seen, five minutes, used once. */
const RUN = "run-1", CO = "co-1";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
type Kept = { revision: string | null; state: string; expiresAtMs: number };
function platform(over: { asks?: string[]; status?: string } = {}) {
  let count = 0;
  const state = {
    asks: over.asks ?? ["store_memory_SEMANTIC", "store_memory_EPISODIC"], status: over.status ?? "RUNNING", company: CO, optionsCompany: CO, id: RUN,
    capture: true as unknown, version: "memory-options.v1", steps: [] as unknown[], kept: new Map<string, Kept>(),
    /** What becomes of the next requests to a path: a status, or "lost": done, but the answer never comes. */
    fate: [] as { at: string; what: number | "lost" | "gone" }[], calls: [] as { path: string; body?: any }[],
    /** Runs right after an accepted yes: what an agent does with it. */
    after: undefined as undefined | (() => void),
    /** Said instead of the state after an answer. */
    says: undefined as undefined | string,
  };
  const set = (name: string, to: string, expiresAtMs = 0): Kept => {
    const next = { revision: uuid(++count), state: to, expiresAtMs };
    state.kept.set(name, next);
    return next;
  };
  const consent = (body: any): [number, unknown] => {
    const name = `${body.origin}_${body.type}`;
    let now: Kept = state.kept.get(name) ?? { revision: null, state: "NONE", expiresAtMs: 0 };
    if (body.action !== "STATUS") {
      if (body.confirmed !== true || body.revision !== now.revision || (body.action === "REVOKE" && now.state !== "ACCEPT")) return [409, { error: "Capture decision changed" }];
      now = set(name, body.action, body.action === "ACCEPT" ? Date.now() + 300_000 : 0);
      state.after?.();
      if (state.says) return [200, { version: "memory-capture.v1", ...now, state: state.says }];
    }
    return [200, { version: "memory-capture.v1", ...now }];
  };
  const fetchImpl = async (url: string, init: any = {}) => {
    const { pathname, searchParams } = new URL(url), path = pathname.replace("/api/v1", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ path, body });
    const at = state.fate.findIndex(f => path === f.at || (body && body.action === f.at)), fate = at < 0 ? undefined : state.fate.splice(at, 1)[0]!.what;
    if (fate === "gone") throw new TypeError("fetch failed");
    if (typeof fate === "number") return new Response(JSON.stringify({ error: "SERVER TEXT" }), { status: fate });
    let answer: [number, unknown] = [404, { error: "SERVER TEXT" }];
    if (path === `/runs/${RUN}`) answer = [200, { id: state.id, companyId: state.company, status: state.status, steps: state.steps }];
    if (path === "/memory/options") {
      expect([searchParams.get("companyId"), searchParams.get("runId")]).toEqual([state.company, RUN]);
      answer = [200, { version: state.version, companyId: state.optionsCompany, read: false, review: false, edit: false, recovery: false, capture: state.capture,
        asks: state.asks.map(name => ({ origin: name.replace(/_[A-Z]+$/, ""), type: /[A-Z]+$/.exec(name)![0] })) }];
    }
    if (path === "/memory/capture-consent") answer = consent(body);
    if (fate === "lost") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  };
  return { state, set, fetchImpl: fetchImpl as MemoryAskOptions["fetchImpl"], answers: () => state.calls.filter(c => c.body && c.body.action !== "STATUS").map(c => `${c.body.action} ${c.body.origin}_${c.body.type}`) };
}
const FACT = "store_memory_SEMANTIC", EVENT = "store_memory_EPISODIC";

/** Types the lines one after another; a function runs instead of a line and looks at the screen first. */
type Step = string | null | ((screen: string) => string | null | Promise<string>);
async function ask(server: ReturnType<typeof platform>, steps: Step[], over: Partial<MemoryAskOptions> = {}) {
  const screen: string[] = [], settled: number[] = [];
  let opened = 0, closed = 0, shownAt = 0, broken: unknown;
  const cfg: Config = over.cfg ?? { apiUrl: "http://127.0.0.1:1/api/v1", token: "synthetic" };
  const left = [...steps];
  const answers: Answers = {
    ask: async () => {
      const step = left.shift();
      if (step === undefined) throw broken = new Error(`Asked once more:\n${screen.join("\n")}`);
      const shown = screen.slice(shownAt).join("\n");
      shownAt = screen.length;
      try { return typeof step === "function" ? await step(shown) : step; } catch (e) { throw broken = e; }
    },
    settle: async () => { settled.push(steps.length - left.length); },
    close: () => { closed++; },
  };
  let error: unknown;
  try {
    await askMemory({ cfg, runId: RUN, signal: new AbortController().signal, open: () => { opened++; return answers; },
      print: text => screen.push(text), fetchImpl: server.fetchImpl, ...over });
  } catch (e) { error = e; }
  if (broken) throw broken;
  expect(left, String(error)).toEqual([]);
  expect(closed).toBe(opened);
  return { text: screen.join("\n"), settled, opened, error };
}
beforeEach(() => setLocale("en"));
afterEach(() => { setLocale("en"); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("what is asked", () => {
  it("only the literal 1 switches it on, and only then the help names the command", () => {
    expect([undefined, "", "0", "true", "1"].map(BRAAVO_MEMORY_ASK => memoryAskOn({ BRAAVO_MEMORY_ASK }))).toEqual([false, false, false, false, true]);
    vi.stubEnv("BRAAVO_MEMORY_ASK", "");
    expect(renderHelp(makeUi({ tty: false }))).not.toContain("run-memory");
    vi.stubEnv("BRAAVO_MEMORY_ASK", "1");
    const words = "braavo run-memory <runId>\n  Say whether a run may remember something";
    expect(renderHelp(makeUi({ tty: false })).split(words)).toHaveLength(2);
    expect(renderHelp(makeUi({ tty: false }), "run-memory")).toContain(words);
    vi.stubEnv("BRAAVO_MEMORY_ASK", "");
    expect(renderHelp(makeUi({ tty: false }), "run-memory")).not.toContain(words);
  });
  it("without a yes nothing but looks goes out", async () => {
    const server = platform();
    const r = await ask(server, ["", "q"]);
    expect(r.error).toBeUndefined();
    expect(server.answers()).toEqual([]);
    expect(r.text).toContain("Without your yes, nothing is kept.");
    expect(r.text).toContain("  A fact   [a1] Allow once\n  An event   [a2] Allow once\n[Enter] Refresh   [q] Close");
    expect(r.text.endsWith(laterText(RUN))).toBe(true);
  });
  it.each([["an older server", { at: "/memory/options", what: 404 }], ["a closed route", { at: "/memory/options", what: 403 }]] as const)("%s: nothing is asked", async (_name, fate) => {
    for (const started of [true, false]) {
      const server = platform();
      server.state.fate.push(fate);
      const r = await ask(server, [], { started });
      expect(r).toMatchObject({ error: undefined, opened: 0, text: started ? "" : "There is nothing left to ask about this run." });
      expect(server.state.calls.some(c => c.path === "/memory/capture-consent")).toBe(false);
    }
  });
  it.each([
    ["the switch of the server is off", { capture: false }], ["another version", { version: "memory-options.v2" }], ["an answer about another company", { optionsCompany: "co-2" }],
    ["no question", { asks: [] }], ["a question without words", { asks: ["send_mail_SEMANTIC"] }], ["another run", { id: "run-2" }], ["a run without a company", { company: "" }],
    ["a finished run", { status: "COMPLETED" }], ["a cancelled run", { status: "CANCELLED" }],
  ])("%s: nothing is asked", async (_name, over) => {
    const server = platform();
    Object.assign(server.state, over);
    expect(await ask(server, [], { started: true })).toMatchObject({ error: undefined, opened: 0, text: "" });
    expect(server.state.calls.some(c => c.path === "/memory/capture-consent")).toBe(false);
  });
  it("a run of another company is never asked about, at the start and later", async () => {
    const first = platform();
    expect((await ask(first, [], { started: true, companyId: "co-2" })).opened).toBe(0);
    expect(first.state.calls.map(c => c.path)).toEqual([`/runs/${RUN}`]);
    const later = platform();
    const r = await ask(later, [() => { later.state.company = later.state.optionsCompany = "co-2"; return ""; }], { companyId: CO });
    expect(r.text).toContain("There is nothing left to ask about this run.");
    expect(later.state.calls.filter(c => c.body).every(c => c.body.companyId === CO)).toBe(true);
    // Not named at the start: the company of the first look holds.
    const unnamed = platform();
    expect((await ask(unnamed, [() => { unnamed.state.company = unnamed.state.optionsCompany = "co-2"; return ""; }])).text).toContain("nothing left to ask");
  });
  it("without a company nothing more is looked for", async () => {
    const server = platform();
    server.state.company = "";
    await ask(server, [], { started: true });
    expect(server.state.calls.map(c => c.path)).toEqual([`/runs/${RUN}`]);
  });
  it("no answer to the first look: said for the command, silent after a start", async () => {
    for (const what of ["gone", 500, 401, 429] as const) for (const at of [`/runs/${RUN}`, "/memory/options"]) {
      const go = async (started: boolean) => { const server = platform(); server.state.fate.push({ at, what }); return ask(server, [], { started }); };
      expect(await go(true)).toMatchObject({ error: undefined, text: "", opened: 0 });
      const command = await go(false);
      expect(command.error).toBeInstanceOf(Error);
      expect(command.text).toBe("");
    }
  });
  it("a failed run has only the hand-over left; an ended one has nothing", async () => {
    const server = platform();
    const r = await ask(server, [
      () => { server.state.status = "FAILED"; server.state.asks = ["handoff_EPISODIC"]; return ""; },
      screen => { expect(screen).toContain("The hand-over note   [a1] Allow once"); expect(screen).not.toContain("A fact"); server.state.status = "COMPLETED"; return ""; },
    ]);
    expect(r.text.endsWith("There is nothing left to ask about this run.")).toBe(true);
  });
  it("says when an agent wanted to keep something without a yes", async () => {
    const server = platform();
    const call = (over: object) => ({ toolCalls: [{ toolName: "store_memory", status: "FAILED", error: "Memory capture requires current consent", ...over }] });
    server.state.steps = [call({ toolName: "send_mail" }), call({ status: "COMPLETED" }), call({ error: "other" }), null, { toolCalls: 5 }];
    const r = await ask(server, [
      screen => { expect(screen).not.toContain("did not have your yes"); server.state.steps = [call({})]; return ""; },
      screen => { expect(screen).toContain("An agent wanted to remember something and did not have your yes."); return "q"; },
    ]);
    expect(r.error).toBeUndefined();
  });
});

describe("the answer", () => {
  it("a yes is for one question, says until when, and can be taken back", async () => {
    const server = platform();
    const r = await ask(server, ["a2", screen => {
      expect(screen).toContain(`  A fact   [a1] Allow once\n  An event   [r2] Take back\n    Allowed until ${clockText(server.state.kept.get(EVENT)!.expiresAtMs)}`);
      return "R2 ";
    }, screen => { expect(screen).toContain("  An event   [a2] Allow once\n[Enter]"); return "q"; }]);
    expect(r.error).toBeUndefined();
    expect(server.answers()).toEqual([`ACCEPT ${EVENT}`, `REVOKE ${EVENT}`]);
    const [yes, no] = server.state.calls.filter(c => c.body && c.body.action !== "STATUS").map(c => c.body);
    expect(yes).toEqual({ version: "memory-capture.v1", companyId: CO, runId: RUN, origin: "store_memory", type: "EPISODIC", action: "ACCEPT", confirmed: true, revision: null });
    expect(no).toMatchObject({ action: "REVOKE", confirmed: true, revision: uuid(1) });
  });
  it("the same word twice is one answer, and the word of the other answer is none", async () => {
    const server = platform();
    await ask(server, ["r1", "a1", "a1", "a1", "r1", "r1", "q"]);
    expect(server.answers()).toEqual([`ACCEPT ${FACT}`, `REVOKE ${FACT}`]);
  });
  it.each(["y", "yes", "1", "a", "a0", "a10", "a1 a2", "a1;", "ls -la", "allow", "ä1", "accept 1", "a1\u007f"])("%j is no answer: nothing is sent, and the keys are said again", async word => {
    const server = platform();
    let before = 0;
    await ask(server, [() => { before = server.state.calls.length; return word; }, screen => {
      expect(screen).toBe("[Enter] Refresh   [q] Close");
      expect(server.state.calls).toHaveLength(before);
      return "q";
    }]);
  });
  it("a number without a question sends no answer", async () => {
    const server = platform();
    await ask(server, ["a3", "r9", "q"]);
    expect(server.answers()).toEqual([]);
  });
  it("used and over are said, and the next yes is a new one", async () => {
    const server = platform();
    const r = await ask(server, ["a1", () => { server.set(FACT, "USED"); server.set(EVENT, "EXPIRED", 5); return ""; }, screen => {
      expect(screen).toContain("A fact   [a1] Allow once\n    Used. One entry was kept.\n  An event   [a2] Allow once\n    The time is over. Nothing was kept.");
      return "a1";
    }, "q"]);
    expect(r.error).toBeUndefined();
    expect(server.answers()).toEqual([`ACCEPT ${FACT}`, `ACCEPT ${FACT}`]);
  });
  it("is bound to what was seen: a state that changed meanwhile is shown, not overwritten", async () => {
    const server = platform();
    await ask(server, [() => { server.set(FACT, "USED"); return "a1"; }, screen => {
      expect(screen).toContain("    Used. One entry was kept.\n    This did not go through. Look at the state, then choose again.");
      expect(server.state.kept.get(FACT)?.state).toBe("USED");
      return "";
    }, screen => { expect(screen).toContain("did not go through"); return "a1"; }, screen => { expect(screen).not.toContain("did not go through"); return "q"; }]);
    expect(server.state.kept.get(FACT)?.state).toBe("ACCEPT");
  });
  it("a lost answer is looked at: what went through is not called a fault, also when it was used at once", async () => {
    for (const used of [false, true]) {
      const server = platform();
      server.state.fate.push({ at: "ACCEPT", what: "lost" });
      if (used) server.state.after = () => { server.set(FACT, "USED"); };
      await ask(server, ["a1", screen => {
        expect(screen).toContain(used ? "Used. One entry was kept." : "Allowed until");
        expect(screen).not.toContain("did not go through");
        return "q";
      }]);
      expect(server.answers()).toHaveLength(1);
    }
  });
  it("an answer that did not arrive is said and never sent again by itself", async () => {
    const server = platform();
    server.state.fate.push({ at: "ACCEPT", what: 503 });
    await ask(server, ["a1", screen => { expect(screen).toContain("A fact   [a1] Allow once\n    This did not go through."); return "q"; }]);
    expect(server.answers()).toHaveLength(1);
    expect(server.state.kept.size).toBe(0);
    // An older use is not the use of this yes.
    server.set(FACT, "USED");
    server.state.fate.push({ at: "ACCEPT", what: 503 });
    await ask(server, ["a1", screen => { expect(screen).toContain("Used. One entry was kept.\n    This did not go through."); return "q"; }]);
  });
  it("a fault is said for as long as it stands: another state or an answer that goes through ends it", async () => {
    const server = platform();
    server.state.fate.push({ at: "ACCEPT", what: 503 });
    await ask(server, ["a1", screen => { expect(screen).toContain("did not go through"); server.set(FACT, "EXPIRED", 1); return ""; }, screen => {
      expect(screen).toContain("The time is over.");
      expect(screen).not.toContain("did not go through");
      server.state.fate.push({ at: `/runs/${RUN}`, what: 503 });
      return "";
    }, screen => { expect(screen.split("did not go through")).toHaveLength(3); return "a1"; }, screen => {
      expect(screen.split("did not go through")).toHaveLength(2); // the other question was not looked at since
      expect(screen).toMatch(/Allowed until .*\n {2}An event/);
      return "q";
    }]);
  });
  it("nobody answers before the state is known: that press only looks again", async () => {
    const server = platform({ asks: [FACT] });
    server.state.fate.push({ at: "STATUS", what: 503 });
    await ask(server, [screen => { expect(screen).toContain("A fact   [a1] Try again\n    This did not go through."); return "a1"; }, screen => {
      expect(screen).toContain("A fact   [a1] Allow once\n[Enter]");
      return "q";
    }]);
    expect(server.answers()).toEqual([]);
  });
  it("a look without an answer keeps the question; one that is refused ends it", async () => {
    const server = platform();
    const r = await ask(server, ["a1", () => { server.state.fate.push({ at: `/runs/${RUN}`, what: "gone" }); return ""; }, screen => {
      expect(screen).toContain("[r1] Take back");
      expect(screen).toContain("This did not go through.");
      server.state.fate.push({ at: `/runs/${RUN}`, what: 404 });
      return "";
    }]);
    expect(r).toMatchObject({ error: undefined });
    expect(r.text.endsWith("There is nothing left to ask about this run.")).toBe(true);
  });
  it("an answer that says something else than what was chosen is looked at again", async () => {
    const server = platform();
    server.state.says = "REJECT";
    server.state.after = () => { server.set(FACT, "NONE"); server.state.kept.delete(FACT); };
    await ask(server, ["a1", screen => { expect(screen).toContain("A fact   [a1] Allow once\n    This did not go through."); return "q"; }]);
    expect(server.state.calls.at(-1)?.body.action).toBe("STATUS");
  });
  it("an unknown answer is no answer", () => {
    const good = { version: "memory-capture.v1", revision: uuid(1), state: "ACCEPT", expiresAtMs: 1 };
    expect(parseConsent(good)).toEqual({ revision: uuid(1), state: "ACCEPT", expiresAtMs: 1 });
    for (const over of [{ version: "memory-capture.v2" }, { revision: "x" }, { revision: null }, { state: "YES" }, { expiresAtMs: "1" }, { more: 1 }]) {
      expect(() => parseConsent({ ...good, ...over })).toThrow("Unexpected answer");
    }
    for (const raw of [null, [], "x"]) expect(() => parseConsent(raw)).toThrow("Unexpected answer");
    expect(parseMemoryAsks({ version: "memory-options.v1", companyId: CO, capture: true, asks: [null, { origin: "handoff", type: "EPISODIC" }, { origin: "handoff", type: "EPISODIC" }] }, CO)).toHaveLength(1);
    expect(runMemoryState(null)).toEqual({ companyId: "", runId: "", status: "", refused: false });
  });
  it.each(["a1", ""])("belongs to one sign-in: after another one nothing is sent (%j)", async word => {
    const server = platform(), cfg: Config = { apiUrl: "http://127.0.0.1:1/api/v1", token: "synthetic" };
    let before = 0;
    const r = await ask(server, [() => { invalidateSession(cfg); before = server.state.calls.length; return word; }], { cfg });
    expect(r.error).toBeInstanceOf(Error);
    expect(server.state.calls).toHaveLength(before);
    expect(server.answers()).toEqual([]);
  });
});

describe("the keyboard", () => {
  it("rests when something changed that the person did not cause, and only then", async () => {
    const server = platform();
    const r = await ask(server, [
      "a1", // 1: the first look came by itself
      "", // their own yes and a look that finds the same: no rest
      () => { server.set(FACT, "USED"); return ""; }, // 3: used meanwhile
      "", // nothing new
      () => { server.state.asks = [EVENT]; return ""; }, // 5: another question stands first
      () => { server.state.fate.push({ at: "ACCEPT", what: "lost" }); server.state.after = () => { server.set(EVENT, "USED"); }; return "a1"; }, // 6: used at once
      "q",
    ]);
    expect(r.error).toBeUndefined();
    expect(r.settled).toEqual([0, 3, 5, 6]);
  });

});

describe.each(["xterm", "dumb"])("the keyboard of a terminal of the kind %s", kind => {
  beforeEach(() => { vi.stubEnv("TERM", kind); });
  function terminal(columns = 80) {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => input }) as any;
    let shown = "";
    const output = { isTTY: true, columns, write: (chunk: unknown) => { shown += String(chunk); return true; } } as any;
    const stop = new AbortController(), interrupt = vi.fn(() => stop.abort(new Error("stopped")));
    const answers = openAnswers(stop.signal, input, output, interrupt);
    return { input, answers, interrupt, shown: () => shown };
  }
  const tick = () => new Promise(resolve => setTimeout(resolve, 20));

  it("what is typed before the question is dropped, whole lines and the beginning of one", async () => {
    const at = terminal();
    at.input.write("a1\ra");
    const rest = at.answers.settle(40);
    at.input.write("1\ra1\ra1\u001b[D\u001b[D"); // the cursor stands before it
    await rest;
    expect(at.shown()).toBe("");
    const answer = at.answers.ask("> ");
    at.input.write("2\r");
    await expect(answer).resolves.toBe("2");
    at.input.write("abc");
    await tick();
    const corrected = at.answers.ask("> ");
    at.input.write("2x\u007f\r");
    // A simple terminal corrects nothing: what comes out there is no answer.
    await expect(corrected).resolves.toBe(kind === "dumb" ? "2x\u007f" : "2");
    expect(at.shown()).toContain("> ");
    at.answers.close();
  });
  it("what is dropped takes no line of the question off the screen, however long it is", async () => {
    const at = terminal(20);
    for (const _turn of [1, 2]) {
      for (const key of "x".repeat(70)) at.input.write(key);
      await tick();
      const answer = at.answers.ask("> ");
      at.input.write("q\r");
      await expect(answer).resolves.toBe("q");
    }
    expect(at.shown()).not.toContain("x");
    expect(at.shown()).not.toMatch(/\u001b\[\d*A/); // no way up to the lines above
    at.answers.close();
  });
  it("one line is one answer: a second one that is typed while the first is sent is dropped", async () => {
    const at = terminal();
    const first = at.answers.ask("> ");
    at.input.write("a1\ra1\ra1\r");
    await expect(first).resolves.toBe("a1");
    expect(at.shown().split("a1")).toHaveLength(2);
    at.input.write("r1\r");
    await tick();
    const second = vi.fn();
    void at.answers.ask("> ").then(second);
    await tick();
    expect(second).not.toHaveBeenCalled();
    at.input.write("q\r");
    await tick();
    expect(second).toHaveBeenCalledWith("q");
    at.answers.close();
  });
  it("a closed input is no answer, Ctrl-C stops the question and the rest before it", async () => {
    const closed = terminal();
    const waits = closed.answers.ask("> ");
    closed.input.write("a1"); // without Enter
    closed.input.end();
    await expect(waits).resolves.toBeNull();
    await expect(closed.answers.ask("> ")).resolves.toBeNull();
    const asked = terminal(), answer = asked.answers.ask("> ");
    asked.input.write("a1\u0003");
    await expect(answer).rejects.toThrow("stopped");
    const resting = terminal(), rest = resting.answers.settle(5_000);
    resting.input.write("\u0003");
    await expect(rest).rejects.toThrow("stopped");
    expect(resting.interrupt).toHaveBeenCalledTimes(1);
  });
});

describe("the end of the question", () => {
  it("a server that is silent after a start does not hold the terminal", async () => {
    const silent: MemoryAskOptions["fetchImpl"] = (_url, init) => new Promise((_, no) => { init.signal.addEventListener("abort", () => no(init.signal.reason)); });
    const began = Date.now();
    expect(await ask(platform(), [], { started: true, firstLookMs: 50, fetchImpl: silent })).toMatchObject({ error: undefined, text: "", opened: 0 });
    expect(Date.now() - began).toBeLessThan(5_000);
    // Only the first look has that limit.
    const server = platform();
    const r = await ask(server, [() => new Promise(resolve => setTimeout(resolve, 100, "a1")), "q"], { started: true, firstLookMs: 60 });
    expect(r.error).toBeUndefined();
    expect(server.answers()).toEqual([`ACCEPT ${FACT}`]);
  });
  it("tells for how long nobody knows whether an answer arrived", async () => {
    const go = async (...fates: { at: string; what: number | "lost" }[]) => {
      const server = platform(), told: boolean[] = [];
      server.state.fate.push(...fates);
      await ask(server, ["a1", "q"], { sending: now => told.push(now) });
      return told;
    };
    expect(await go()).toEqual([true, false]);
    expect(await go({ at: "ACCEPT", what: "lost" })).toEqual([true, false]); // the look after it said how it stands
    expect((await go({ at: "ACCEPT", what: 409 }))[1]).toBe(false);
    const server = platform(), told: boolean[] = [];
    await ask(server, [() => { server.state.fate.push({ at: "ACCEPT", what: "lost" }, { at: "STATUS", what: 503 }); return "a1"; },
      () => { expect(told).toEqual([true]); server.state.fate.push({ at: "STATUS", what: 503 }); return ""; }, // only the other question was seen
      () => { expect(told).toEqual([true]); return ""; },
      () => { expect(told).toEqual([true, false]); return "q"; }], { sending: now => told.push(now) });
  });
  it("a closed input ends the question, a stop during a request sends nothing more", async () => {
    const server = platform();
    expect((await ask(server, [null])).text.endsWith(laterText(RUN))).toBe(true);
    expect(server.answers()).toEqual([]);
    const stop = new AbortController(), stopped = platform();
    stopped.state.after = () => stop.abort(new Error("stopped"));
    const r = await ask(stopped, ["a1"], { signal: stop.signal });
    expect((r.error as Error).message).toBe("stopped");
    expect(stopped.state.calls.at(-1)?.body.action).toBe("ACCEPT");
  });
});

describe("in every language", () => {
  it("each sentence has its own words, with the same places for values", () => {
    for (const [source] of memoryAskRows) for (const locale of LOCALES) {
      const words = catalogue[locale][source];
      expect(words, `${locale}: ${source}`).toBeTruthy();
      if (locale !== "en") expect(words, `${locale}: ${source}`).not.toBe(source);
      expect(words.match(/\{\d+\}/g) ?? []).toEqual(source.match(/\{\d+\}/g) ?? []);
    }
  });
  it.each(LOCALES.filter(l => l !== "en"))("%s: nothing of the question is left in English", async locale => {
    setLocale(locale);
    const server = platform({ asks: [FACT, EVENT, "store_memory_PROCEDURAL", "generate_brand_voice_SEMANTIC", "generate_icp_SEMANTIC", "handoff_EPISODIC"] });
    server.state.steps = [{ toolCalls: [{ toolName: "store_memory", status: "FAILED", error: "Memory capture requires current consent" }] }];
    server.set(EVENT, "USED");
    server.set("handoff_EPISODIC", "EXPIRED", 1);
    server.state.fate.push({ at: "REVOKE", what: 503 });
    const r = await ask(server, ["a1", "r1", "q"]);
    const text = r.text.replace(/[\u2066-\u2069]/g, "").replaceAll("[Enter]", "").replace(`braavo run-memory ${RUN}`, "").replaceAll(clockText(server.state.kept.get(FACT)!.expiresAtMs), "");
    for (const [source] of memoryAskRows) for (const part of source.split(/\{\d\}/)) if (part.length > 3) expect(text).not.toContain(part);
    expect(text).not.toMatch(/\{\d\}|undefined/);
  });
});
