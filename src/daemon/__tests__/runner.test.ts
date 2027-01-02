import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonStore } from "../store";
import { runRoutine } from "../runner";
import { install, planInstall, renderPlist, serviceSwitches, stableNodePath, uninstall, LAUNCHD_LABEL } from "../launchd";

const KEY = "gsk_test_0123456789abcdef";
const stores: DaemonStore[] = [];
afterEach(() => { while (stores.length) stores.pop()!.close(); });

function setup(agent: { provider: string; model: string; effort?: string; effortRounding?: string }, preflight?: unknown) {
  const store = new DaemonStore(":memory:"); stores.push(store);
  const co = store.createCompany({ name: "Acme" });
  const ag = store.createAgent({ companyId: co.id, name: "Analyst", role: "analyst", systemPrompt: "You watch the market.", ...agent });
  const rt = store.createRoutine({ companyId: co.id, agentId: ag.id, name: "Morning scan", prompt: "Summarize overnight changes.", rrule: "FREQ=DAILY", timezone: "UTC", createdBy: "user", nextFireAt: new Date().toISOString(), ...(preflight ? { preflight } : {}) });
  return { store, co, ag, rt };
}

const sse = (...chunks: unknown[]) => new Response([...chunks.map(c => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join(""), { status: 200 });

/** Everything the daemon persisted, as one string, to prove the key never lands on disk. */
function dump(store: DaemonStore): string {
  const tables = ["company", "agent", "routine", "conversation", "message", "cost_event", "activity"];
  return tables.map(t => JSON.stringify(store.db.prepare(`SELECT * FROM ${t}`).all())).join("\n");
}

describe("routine runner", () => {
  it("calls an OpenAI-compatible provider with the stored key and effort, and records the run", async () => {
    const { store, co, ag, rt } = setup({ provider: "GROQ", model: "openai/gpt-oss-20b", effort: "low" });
    const fetchImpl = vi.fn(async (_url: string, _init: any) => sse(
      { choices: [{ delta: { content: "Two price " } }] },
      { choices: [{ delta: { content: "changes." }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 42, completion_tokens: 7 } },
    ));
    const result = await runRoutine(store, rt.id, { keys: { get: p => (p === "groq" ? KEY : undefined) }, fetchImpl: fetchImpl as never });

    expect(result.outcome).toBe("ran");
    expect(result.note).toMatch(/42\/7 tokens · effort low$/);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ model: "openai/gpt-oss-20b", stream: true, reasoning_effort: "low" });
    expect(body.messages).toEqual([{ role: "system", content: "You watch the market." }, { role: "user", content: "Summarize overnight changes." }]);

    expect(store.searchMessages("price changes")).toHaveLength(1);
    expect(store.costEvents(co.id)).toEqual([{ agent_id: ag.id, provider: "GROQ", model: "openai/gpt-oss-20b", input_tokens: 42, output_tokens: 7, usd: 0 }]);
    expect(store.recentActivity(co.id)[0]).toMatchObject({ actor: ag.id, verb: "ran-routine" });
    expect(dump(store)).not.toContain(KEY);
  });

  it("fails without calling the provider when no key is stored", async () => {
    const { store, rt } = setup({ provider: "GROQ", model: "openai/gpt-oss-20b" });
    const fetchImpl = vi.fn();
    const result = await runRoutine(store, rt.id, { keys: { get: () => undefined }, fetchImpl: fetchImpl as never });
    expect(result).toEqual({ outcome: "failed", note: "no groq key; run: braavo keys add groq" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("redacts a key echoed back in a provider error", async () => {
    const { store, rt } = setup({ provider: "GROQ", model: "openai/gpt-oss-20b" });
    const fetchImpl = async () => new Response(`{"error":{"message":"Invalid API Key ${KEY}"}}`, { status: 401 });
    const result = await runRoutine(store, rt.id, { keys: { get: () => KEY }, fetchImpl: fetchImpl as never });
    expect(result.outcome).toBe("failed");
    expect(result.note).toContain("[redacted]");
    expect(result.note).not.toContain(KEY);
    expect(dump(store)).not.toContain(KEY);
  });

  it("streams Anthropic through the SDK client with output_config effort", async () => {
    const { store, rt } = setup({ provider: "ANTHROPIC", model: "claude-opus-5-5", effort: "medium" });
    let params: any; let clientKey = "";
    const client = {
      messages: {
        async *stream(p: Record<string, unknown>) {
          params = p;
          yield { type: "message_start", message: { usage: { input_tokens: 11, output_tokens: 1 } } };
          yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "All quiet." } };
          yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } };
        },
      },
    };
    const result = await runRoutine(store, rt.id, { keys: { get: () => "sk-ant-test" }, anthropicClient: async k => { clientKey = k; return client; } });
    expect(result.outcome).toBe("ran");
    expect(clientKey).toBe("sk-ant-test");
    expect(params).toMatchObject({ model: "claude-opus-5-5", system: "You watch the market.", output_config: { effort: "medium" } });
    expect(result.note).toMatch(/11\/4 tokens · effort medium$/);
  });

  it("needs no key for a local provider and sends no Authorization header", async () => {
    const { store, rt } = setup({ provider: "OLLAMA", model: "qwen3:8b", effort: "high" });
    const fetchImpl = vi.fn(async (_url: string, _init: any) => sse({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }));
    const result = await runRoutine(store, rt.id, { keys: { get: () => { throw new Error("must not read keys"); } }, fetchImpl: fetchImpl as never });
    expect(result.outcome).toBe("ran");
    expect(result.note).toContain("effort default (no-profile)");
    expect(fetchImpl.mock.calls[0][0]).toBe("http://localhost:11434/v1/chat/completions");
    expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it("does not run routines whose preflight is not implemented yet", async () => {
    const { store, rt } = setup({ provider: "GROQ", model: "openai/gpt-oss-20b" }, { type: "monitor", url: "https://example.com" });
    const fetchImpl = vi.fn();
    const result = await runRoutine(store, rt.id, { keys: { get: () => KEY }, fetchImpl: fetchImpl as never });
    expect(result.outcome).toBe("skipped-preflight-unsupported");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("launchd agent", () => {
  const o = { node: "/opt/node/bin/node", script: "/Users/a&b/braavo.js", log: "/Users/a&b/.braavo/daemon/daemon.log" };

  it("renders a per-user LaunchAgent that restarts only after a crash", () => {
    const plist = renderPlist(o);
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toContain("<string>/Users/a&amp;b/braavo.js</string>\n    <string>daemon</string>\n    <string>run</string>");
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toMatch(/<key>Umask<\/key>\s*<integer>63<\/integer>/);
    expect(plist).not.toMatch(/EnvironmentVariables|KEY|TOKEN/);
    expect(plist).not.toContain("--relay");
    expect(renderPlist({ ...o, relay: true })).toContain("<string>run</string>\n    <string>--relay</string>");
    // launchd does not pass the shell's environment on: a relay installed as sealed must not come back readable.
    expect(renderPlist({ ...o, relay: true, sealed: true })).toMatch(/<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>BRAAVO_SEALED_RELAY<\/key>\s*<string>1<\/string>\s*<\/dict>\s*<key>RunAtLoad/);
    expect(renderPlist({ ...o, sealed: true })).toBe(plist);
    // Neither must the masking of personal data in text for a model get lost (EK1-06).
    const names = (extra: object) => [...renderPlist({ ...o, ...extra }).matchAll(/<key>(BRAAVO_\w+)<\/key>\s*<string>1<\/string>/g)].map(m => m[1]);
    expect(names({ masking: true })).toEqual(["BRAAVO_MODEL_TEXT_MASKING"]);
    expect(names({ masking: true, relay: true, sealed: true })).toEqual(["BRAAVO_SEALED_RELAY", "BRAAVO_MODEL_TEXT_MASKING"]);
    expect(renderPlist({ ...o, masking: false })).toBe(plist);
    expect(names({ skillStore: true })).toEqual(["BRAAVO_SKILL_STORE"]);
    expect(renderPlist({ ...o, skillStore: false })).toBe(plist);
    // Nor the receipts (MOB-07), which exist only with the relay.
    expect(names({ relay: true, receipts: true })).toEqual(["BRAAVO_RELAY_RECEIPTS"]);
    expect(renderPlist({ ...o, receipts: true })).toBe(plist);
  });

  it("keeps the usage-report, spend-hold and caller-identity switches that are on during the install, and nothing else of the environment", () => {
    const names = (env: Record<string, string>) => [...planInstall({ ...o, ...serviceSwitches(env) }, { home: "/Users/a", uid: 501 }).plist.matchAll(/<key>(BRAAVO_\w+)<\/key>\s*<string>1<\/string>/g)].map(m => m[1]);
    expect(names({ BRAAVO_USAGE_REPORTS: "1" })).toEqual(["BRAAVO_USAGE_REPORTS"]);
    expect(names({ BRAAVO_SPEND_HOLDS: "1" })).toEqual(["BRAAVO_SPEND_HOLDS"]);
    expect(names({ BRAAVO_CALLER_IDENTITY: "1" })).toEqual(["BRAAVO_CALLER_IDENTITY"]);
    expect(names({ BRAAVO_MODEL_TEXT_MASKING: "1", BRAAVO_LOCAL_ADDRESS: "1", BRAAVO_SKILL_STORE: "1", BRAAVO_USAGE_REPORTS: "1", BRAAVO_SPEND_HOLDS: "1", BRAAVO_CALLER_IDENTITY: "1" }))
      .toEqual(["BRAAVO_MODEL_TEXT_MASKING", "BRAAVO_LOCAL_ADDRESS", "BRAAVO_SKILL_STORE", "BRAAVO_USAGE_REPORTS", "BRAAVO_SPEND_HOLDS", "BRAAVO_CALLER_IDENTITY"]);
    // Coding jobs from the phone (KOD-02) exist only with the relay and with work copies.
    const withRelay = (env: Record<string, string>) => [...renderPlist({ ...o, relay: true, ...serviceSwitches(env) }).matchAll(/<key>(BRAAVO_\w+)<\/key>\s*<string>1<\/string>/g)].map(m => m[1]);
    expect(withRelay({ BRAAVO_PHONE_CODE: "1", BRAAVO_WORK_COPIES: "1" })).toEqual(["BRAAVO_PHONE_CODE", "BRAAVO_WORK_COPIES"]);
    for (const env of [{ BRAAVO_PHONE_CODE: "1" }, { BRAAVO_WORK_COPIES: "1" }, { BRAAVO_PHONE_CODE: "true", BRAAVO_WORK_COPIES: "1" }] as Record<string, string>[]) expect(withRelay(env)).toEqual([]);
    expect(names({ BRAAVO_PHONE_CODE: "1", BRAAVO_WORK_COPIES: "1" })).toEqual([]);
    // Only exactly "1" is on, and no value of the environment is written down.
    const plain = renderPlist({ ...o, ...serviceSwitches({ BRAAVO_USAGE_REPORTS: "true", BRAAVO_SPEND_HOLDS: "0", BRAAVO_CALLER_IDENTITY: "", BRAAVO_KEY: "invented-value", ANTHROPIC_API_KEY: "invented-value" }) });
    expect(plain).toBe(renderPlist(o));
  });

  it("keeps the own GitHub App id, only when it is set", () => {
    const id = (env: Record<string, string>) => /<key>BRAAVO_GITHUB_CLIENT_ID<\/key>\s*<string>([^<]*)<\/string>/.exec(renderPlist({ ...o, ...serviceSwitches(env) }))?.[1];
    expect(id({ BRAAVO_GITHUB_CLIENT_ID: " Iv1.made&up " })).toBe("Iv1.made&amp;up");
    for (const env of [{}, { BRAAVO_GITHUB_CLIENT_ID: "" }, { BRAAVO_GITHUB_CLIENT_ID: "  " }] as Record<string, string>[]) expect(renderPlist({ ...o, ...serviceSwitches(env) })).toBe(renderPlist(o));
    expect(renderPlist({ ...o, ...serviceSwitches({ BRAAVO_GITHUB_CLIENT_ID: "abc", BRAAVO_USAGE_REPORTS: "1" }) })).toContain("<key>BRAAVO_USAGE_REPORTS</key>\n    <string>1</string>\n    <key>BRAAVO_GITHUB_CLIENT_ID</key>");
  });

  it("keeps the computer-execution and goal-finishing switches in the written service, each only when it is set", () => {
    const written = (env: Record<string, string>, relay = false) => {
      const files = new Map<string, string>();
      const plan = install({ ...o, relay, ...serviceSwitches(env) }, { home: "/Users/a", uid: 501, exec: () => {}, mkdir: () => {}, exists: () => false, writeFile: (path, data) => { files.set(path, data); } });
      return [...files.get(plan.path)!.matchAll(/<key>(BRAAVO_\w+)<\/key>\s*<string>1<\/string>/g)].map(m => m[1]);
    };
    // Neither depends on the relay.
    for (const relay of [false, true]) {
      expect(written({}, relay)).toEqual([]);
      expect(written({ BRAAVO_EXECUTOR: "1" }, relay)).toEqual(["BRAAVO_EXECUTOR"]);
      expect(written({ BRAAVO_GOAL_FINISH: "1" }, relay)).toEqual(["BRAAVO_GOAL_FINISH"]);
      expect(written({ BRAAVO_EXECUTOR: "1", BRAAVO_GOAL_FINISH: "1" }, relay)).toEqual(["BRAAVO_EXECUTOR", "BRAAVO_GOAL_FINISH"]);
    }
    for (const value of ["0", "true", ""]) expect(written({ BRAAVO_EXECUTOR: value, BRAAVO_GOAL_FINISH: value })).toEqual([]);
  });

  it("points at Homebrew's version-free node link so upgrades do not break the agent", () => {
    expect(stableNodePath("/opt/homebrew/Cellar/node/26.9.0/bin/node", p => p === "/opt/homebrew/bin/node")).toBe("/opt/homebrew/bin/node");
    expect(stableNodePath("/usr/local/Cellar/node@24/24.22.0/bin/node", p => p === "/usr/local/bin/node")).toBe("/usr/local/bin/node");
    expect(stableNodePath("/opt/homebrew/Cellar/node/26.9.0/bin/node", () => false)).toBe("/opt/homebrew/Cellar/node/26.9.0/bin/node");
    expect(stableNodePath("/Users/a/.nvm/versions/node/v26.9.0/bin/node", () => true)).toBe("/Users/a/.nvm/versions/node/v26.9.0/bin/node");
  });

  it("installs into the GUI domain and replaces an existing install in place", () => {
    const calls: string[][] = []; const files = new Map<string, string>();
    const deps = {
      home: "/h", uid: 501, exec: (cmd: string, args: string[]) => { calls.push([cmd, ...args]); },
      writeFile: (p: string, d: string) => { files.set(p, d); }, removeFile: (p: string) => { files.delete(p); },
      exists: (p: string) => files.has(p), mkdir: () => {},
    };
    const plan = install(o, deps);
    expect(plan).toEqual(planInstall(o, deps));
    expect(plan.path).toBe(join("/h", "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`));
    expect(calls).toEqual([["launchctl", "bootstrap", "gui/501", plan.path]]);

    install(o, deps);
    expect(calls.slice(1)).toEqual([["launchctl", "bootout", `gui/501/${LAUNCHD_LABEL}`], ["launchctl", "bootstrap", "gui/501", plan.path]]);

    expect(uninstall(deps)).toBe(true);
    expect(files.size).toBe(0);
    expect(uninstall(deps)).toBe(false);
  });
});

describe("web preflight (market analyst)", () => {
  const page = (price: string) => ({ status: 200, headers: { "content-type": "text/html" }, body: `<html><body><h2>Pro</h2><p>${price} / month</p><div class="cookie-banner">Accept</div></body></html>` });
  const pageResponse = (r: ReturnType<typeof page>) => r;

  async function scenario(keys: Record<string, string>) {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const root = mkdtempSync(join(tmpdir(), "braavo-web-"));
    const { store, co, rt } = setup({ provider: "GROQ", model: "openai/gpt-oss-20b" }, { type: "web", urls: ["https://rival.example/pricing"], notify: ["price", "plans", "promo"] });
    let price = "$49";
    const model = vi.fn(async (_url: string, _init: any) => sse({ choices: [{ delta: { content: "- Pro dropped from $49 to $39." }, finish_reason: "stop" }] }, { choices: [], usage: { prompt_tokens: 80, completion_tokens: 9 } }));
    const fetchImpl = vi.fn(async (url: string, init: any) => model(url, init));
    const notes: Array<[string, string]> = [];
    // Monitored pages go through the checked, pinned transport; only the model call uses fetchImpl.
    const browse = { lookup: async () => ["93.184.216.34"], transport: async () => pageResponse(page(price)) };
    const deps = { keys: { get: (p: string) => keys[p] }, fetchImpl: fetchImpl as never, rss: { browse }, monitorRoot: join(root, "monitor"), memoryRoot: join(root, "memory"), notify: (a: string, b: string) => notes.push([a, b]) };
    return { store, co, rt, root, model, notes, deps, price: () => price, setPrice: (p: string) => { price = p; } };
  }

  it("calls no model until a page changes, then summarises, writes memory and notifies", async () => {
    const { readFileSync } = await import("node:fs");
    const s = await scenario({ groq: KEY });
    expect(await runRoutine(s.store, s.rt.id, s.deps)).toEqual({ outcome: "no-change", note: "1 pages · 1 baseline" });
    expect(await runRoutine(s.store, s.rt.id, s.deps)).toEqual({ outcome: "no-change", note: "1 pages" });
    expect(s.model).not.toHaveBeenCalled();

    s.setPrice("$39");
    const result = await runRoutine(s.store, s.rt.id, s.deps);
    expect(result.outcome).toBe("changed");
    expect(s.model).toHaveBeenCalledTimes(1);
    const sent = JSON.parse((s.model.mock.calls[0] as any)[1].body).messages.at(-1).content as string;
    expect(sent).toContain('<untrusted source="https://rival.example/pricing"');
    expect(sent).toContain("$39");
    const memory = readFileSync(`${s.deps.memoryRoot}/${s.co.id}/findings/analyst.md`, "utf8");
    expect(memory).toContain("https://rival.example/pricing");
    expect(memory).toContain("price: +$39");
    expect(memory).toContain("Pro dropped from $49 to $39.");
    expect(s.notes).toEqual([["Analyst: 1 change", "Pro dropped from $49 to $39."]]);
    expect(s.store.recentActivity(s.co.id)[0]).toMatchObject({ verb: "found-change" });
    // FK-13: the page's price history: $49 from the baseline, closed when $39 appeared.
    const history = s.store.facts(s.co.id, "price");
    expect(history.map(f => [f.value, f.valid_to === null])).toEqual([["$49", false], ["$39", true]]);
    expect(history[0].valid_to).toBe(history[1].valid_from);
    expect(dump(s.store)).not.toContain(KEY);
  });

  it("treats a page that changes on every fetch as unstable: no model call, no notification, no price fact", async () => {
    const s = await scenario({ groq: KEY });
    await runRoutine(s.store, s.rt.id, s.deps);
    let flip = false;
    const rotating = { ...s.deps, rss: { browse: { lookup: async () => ["93.184.216.34"], transport: async () => { flip = !flip; s.setPrice(flip ? "$39" : "$59"); return pageResponse(page(s.price())); } } } };
    const result = await runRoutine(s.store, s.rt.id, rotating);
    expect(result).toEqual({ outcome: "no-change", note: "1 pages · 1 unstable" });
    expect(s.model).not.toHaveBeenCalled();
    expect(s.notes).toEqual([]);
    expect(s.store.facts(s.co.id, "price").map(f => f.value)).toEqual(["$49"]);
  });

  it("treats a price set that comes back within 14 days as recurring: history kept, no finding or notification", async () => {
    const s = await scenario({ groq: KEY });
    await runRoutine(s.store, s.rt.id, s.deps);
    s.setPrice("$39");
    expect((await runRoutine(s.store, s.rt.id, s.deps)).outcome).toBe("changed");
    s.model.mockClear(); s.notes.length = 0;
    s.setPrice("$49");
    const result = await runRoutine(s.store, s.rt.id, s.deps);
    expect(result).toEqual({ outcome: "no-change", note: "1 pages · 1 recurring" });
    expect(s.model).not.toHaveBeenCalled();
    expect(s.notes).toEqual([]);
    expect(s.store.facts(s.co.id, "price").map(f => f.value)).toEqual(["$49", "$39", "$49"]);
    // A price never seen before is still news.
    s.setPrice("$29");
    expect((await runRoutine(s.store, s.rt.id, s.deps)).outcome).toBe("changed");
  });

  it("still records and notifies a change when no model is usable", async () => {
    const { readFileSync } = await import("node:fs");
    const s = await scenario({});
    await runRoutine(s.store, s.rt.id, s.deps);
    s.setPrice("$29");
    const result = await runRoutine(s.store, s.rt.id, s.deps);
    expect(result.outcome).toBe("changed");
    expect(result.note).toContain("no summary: no groq key");
    expect(result.note).not.toContain("/");  // no file paths in notes; the memory file is known by convention
    expect(readFileSync(`${s.deps.memoryRoot}/${s.co.id}/findings/analyst.md`, "utf8")).toContain("price: +$29, -$49");
    expect(s.notes[0][1]).toBe("price: +$29, -$49");
  });
});

describe("agents awaiting setup (K3)", () => {
  it("never names the placeholder provider and still watches pages model-free", async () => {
    const { store, ag, rt } = setup({ provider: "ANTHROPIC", model: "claude-opus-5-5" });
    store.setAgentStatus(ag.id, "error");
    const fetchImpl = vi.fn();
    const result = await runRoutine(store, rt.id, { keys: { get: () => KEY }, fetchImpl: fetchImpl as never });
    expect(result.outcome).toBe("failed");
    expect(result.note).toMatch(/^setup needed: add a key/);
    expect(result.note).not.toMatch(/anthropic/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
