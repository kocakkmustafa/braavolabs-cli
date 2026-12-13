import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonStore } from "../store";
import { runRoutine, type RunnerDeps } from "../runner";
import { DEFAULT_POLICY, type PinnedTransport } from "../browse";
import { RunRegistry, stopEverything } from "../runs";

// BRA-231 PR-2 (review r2 Ş2): Stop that cuts the summary call of an RSS or web routine must leave NO trace:
// no memory finding, no notification, the feed's seen list and the page's snapshot stay where they were,
// so the change is offered again after a resume.

const KEY = "test-placeholder";
const stores: DaemonStore[] = []; const dirs: string[] = [];
afterEach(() => { while (stores.length) stores.pop()!.close(); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
async function waitUntil(cond: () => boolean, ms = 6_000) { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return cond(); }

const sse = (text: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
/** A model call that never answers and errors only when the request is aborted (like fetch does). */
const hangUntilAbort = (init?: { signal?: AbortSignal }) => new Response(new ReadableStream({
  start(c) { init?.signal?.addEventListener("abort", () => c.error(new Error("aborted"))); },
}), { status: 200 });

function setup(preflight: unknown) {
  const store = new DaemonStore(":memory:"); stores.push(store);
  const root = mkdtempSync(join(tmpdir(), "stopfeeds-")); dirs.push(root);
  const co = store.createCompany({ name: "Acme" });
  const ag = store.createAgent({ companyId: co.id, name: "Analyst", role: "analyst", systemPrompt: "x", provider: "GROQ", model: "openai/gpt-oss-20b" });
  const rt = store.createRoutine({ companyId: co.id, agentId: ag.id, name: "Watch", prompt: "Summarise.", rrule: "FREQ=DAILY", timezone: "UTC", createdBy: "user", nextFireAt: new Date().toISOString(), preflight });
  const runs = new RunRegistry(() => store.stoppedAt() !== null);
  const notes: Array<[string, string]> = [];
  const findings = join(root, "mem", co.id, "findings", "analyst.md");
  return { store, root, co, rt, runs, notes, findings };
}

describe("rss routine", () => {
  const feed = (...titles: string[]) => `<rss version="2.0"><channel>${titles.map(t => `<item><title>${t}</title><link>https://blog.example/${t}</link><guid>${t}</guid><description>About ${t}</description></item>`).join("")}</channel></rss>`;

  it("negative: Stop cuts the summary → no finding, no notification, seen list unchanged; after resume the new post is offered again", async () => {
    const s = setup({ type: "rss", urls: ["https://blog.example/feed.xml"] });
    let xml = feed("a");
    const transport = vi.fn<PinnedTransport>(async () => ({ status: 200, headers: { "content-type": "application/rss+xml" }, body: xml }));
    let model: (init?: { signal?: AbortSignal }) => Response = () => sse("One new post.");
    const fetchImpl = vi.fn(async (_u: unknown, init?: { signal?: AbortSignal }) => model(init));
    const deps: RunnerDeps = {
      keys: { get: () => KEY }, fetchImpl: fetchImpl as never, runs: s.runs, notify: (a, b) => s.notes.push([a, b]),
      monitorRoot: join(s.root, "m"), memoryRoot: join(s.root, "mem"), rss: { policy: DEFAULT_POLICY, browse: { transport, lookup: async () => ["93.184.216.34"] } },
    };
    expect(await runRoutine(s.store, s.rt.id, deps)).toMatchObject({ outcome: "no-change" });     // baseline
    const seenFile = join(deps.monitorRoot!, s.rt.id.replace(/[^A-Za-z0-9_-]/g, ""), "rss-seen.json");
    const seenBefore = readFileSync(seenFile, "utf8");
    xml = feed("c", "a");
    model = hangUntilAbort;
    const running = runRoutine(s.store, s.rt.id, deps);
    expect(await waitUntil(() => fetchImpl.mock.calls.length === 1)).toBe(true);
    stopEverything({ store: s.store, runs: s.runs }, "phone");
    expect(await running).toMatchObject({ outcome: "stopped" });
    expect(existsSync(s.findings)).toBe(false);          // nothing written to memory
    expect(s.notes).toEqual([]);                          // nobody was told
    expect(readFileSync(seenFile, "utf8")).toBe(seenBefore); // the post is not marked as seen
    // Resume: the post that Stop swallowed is offered again.
    s.store.clearStopped();
    model = () => sse("One new post.");
    const again = await runRoutine(s.store, s.rt.id, deps);
    expect(again).toMatchObject({ outcome: "changed" });
    expect(again.note).toContain("1 new");
    expect(readFileSync(s.findings, "utf8")).toContain("One new post.");
    expect(s.notes).toHaveLength(1);
  }, 20_000);
});

describe("web routine", () => {
  // Monitored pages come through the checked, pinned transport; fetchImpl only serves the model.
  const page = (price: string) => ({ status: 200, headers: { "content-type": "text/html" }, body: `<html><body><h2>Pro</h2><p>${price} / month</p></body></html>` });
  const webBrowse = (priceOf: (url: string) => string) => ({ lookup: async () => ["93.184.216.34"], transport: (async ({ url }: { url: URL }) => page(priceOf(url.toString()))) as PinnedTransport });

  it("negative: Stop cuts the summary → no finding, no notification, the page snapshot stays; after resume the change is offered again", async () => {
    const s = setup({ type: "web", urls: ["https://rival.example/pricing"], notify: ["price", "plans", "promo"] });
    let price = "$49";
    let model: (init?: { signal?: AbortSignal }) => Response = () => sse("- Pro dropped from $49 to $39.");
    const fetchImpl = vi.fn(async (_url: string, init?: { signal?: AbortSignal }) => model(init));
    const modelCalls = () => fetchImpl.mock.calls.length;
    const deps: RunnerDeps = { keys: { get: () => KEY }, fetchImpl: fetchImpl as never, rss: { browse: webBrowse(() => price) }, runs: s.runs, notify: (a, b) => s.notes.push([a, b]), monitorRoot: join(s.root, "monitor"), memoryRoot: join(s.root, "mem") };
    expect(await runRoutine(s.store, s.rt.id, deps)).toMatchObject({ outcome: "no-change", note: "1 pages · 1 baseline" });
    price = "$39";
    model = hangUntilAbort;
    const running = runRoutine(s.store, s.rt.id, deps);
    expect(await waitUntil(() => modelCalls() === 1)).toBe(true);
    stopEverything({ store: s.store, runs: s.runs }, "phone");
    expect(await running).toMatchObject({ outcome: "stopped" });
    expect(existsSync(s.findings)).toBe(false);
    expect(s.notes).toEqual([]);
    // Resume: the price change that Stop swallowed is still a change.
    s.store.clearStopped();
    model = () => sse("- Pro dropped from $49 to $39.");
    const again = await runRoutine(s.store, s.rt.id, deps);
    expect(again.outcome).toBe("changed");
    expect(readFileSync(s.findings, "utf8")).toContain("$39");
    expect(s.notes).toHaveLength(1);
  }, 20_000);

  it("negative (Codex P2 r6): one page with an unreadable state.json is a failed page — the other page's change is still summarised and notified", async () => {
    const urls = ["https://rival.example/a", "https://rival.example/b"];
    const s = setup({ type: "web", urls, notify: ["price", "plans", "promo"] });
    const price: Record<string, string> = { "https://rival.example/a": "$49", "https://rival.example/b": "$19" };
    const fetchImpl = vi.fn(async (_u: string) => sse("- Page A dropped from $49 to $39."));
    const deps: RunnerDeps = { keys: { get: () => KEY }, fetchImpl: fetchImpl as never, rss: { browse: webBrowse(u => price[u]) }, runs: s.runs, notify: (a, b) => s.notes.push([a, b]), monitorRoot: join(s.root, "monitor"), memoryRoot: join(s.root, "mem") };
    await runRoutine(s.store, s.rt.id, deps);                                   // baseline for both pages
    const pid = (url: string) => `p-${createHash("sha256").update(url).digest("hex").slice(0, 12)}`;
    const dir = join(deps.monitorRoot!, s.rt.id.replace(/[^A-Za-z0-9_-]/g, ""));
    writeFileSync(join(dir, pid(urls[1]), "state.json"), "{ torn");              // page B's state is unreadable
    price["https://rival.example/a"] = "$39";                                    // page A really changes
    const r = await runRoutine(s.store, s.rt.id, deps);
    expect(r.outcome).toBe("changed");
    expect(r.note).toContain("1 failed");
    expect(s.notes).toHaveLength(1);
  }, 20_000);

  it("negative (Codex P2 r5): Stop cuts the summary → the price FACT of the cancelled change is not kept either; a later real $39 change is still summarised and notified", async () => {
    const s = setup({ type: "web", urls: ["https://rival.example/pricing"], notify: ["price", "plans", "promo"] });
    const url = "https://rival.example/pricing";
    let price = "$49";
    let model: (init?: { signal?: AbortSignal }) => Response = () => sse("- Pro dropped from $49 to $39.");
    const fetchImpl = vi.fn(async (_u: string, init?: { signal?: AbortSignal }) => model(init));
    const modelCalls = () => fetchImpl.mock.calls.length;
    const deps: RunnerDeps = { keys: { get: () => KEY }, fetchImpl: fetchImpl as never, rss: { browse: webBrowse(() => price) }, runs: s.runs, notify: (a, b) => s.notes.push([a, b]), monitorRoot: join(s.root, "monitor"), memoryRoot: join(s.root, "mem") };
    await runRoutine(s.store, s.rt.id, deps);                                    // baseline $49
    price = "$39"; model = hangUntilAbort;
    const running = runRoutine(s.store, s.rt.id, deps);
    expect(await waitUntil(() => modelCalls() === 1)).toBe(true);
    stopEverything({ store: s.store, runs: s.runs }, "phone");
    expect(await running).toMatchObject({ outcome: "stopped" });
    expect(s.store.facts(s.co.id, "price", url).map(f => f.value)).toEqual(["$49"]);   // the cancelled $39 left no fact
    // Resume while the page is back at $49 …
    s.store.clearStopped(); price = "$49";
    expect(await runRoutine(s.store, s.rt.id, deps)).toMatchObject({ outcome: "no-change" });
    // … and then the $39 really arrives: it is a new change, not a "recurring" one.
    price = "$39"; model = () => sse("- Pro dropped from $49 to $39.");
    expect((await runRoutine(s.store, s.rt.id, deps)).outcome).toBe("changed");
    expect(s.notes).toHaveLength(1);
  }, 20_000);
});
