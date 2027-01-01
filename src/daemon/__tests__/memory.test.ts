import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { request } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { ChatService } from "../chat";
import { Daemon } from "../server";
import { runTask } from "../tasks";
import { agentSlug, chunks, CompanyMemory, departmentOf, scopeOf, withMemory } from "../memory";
import { expectMode } from "../../test-support/platform";

// BRA-293 r2: a deterministic way to put an outside write into the gap right after OUR file write (no sleep, no real race):
// the real write happens first, then the hook (one-shot) runs. Everything else in this file sees the plain filesystem.
const fsHook = vi.hoisted(() => ({ after: null as null | (() => void) }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  const wrap = <F extends (...a: never[]) => unknown>(f: F) => ((...a: Parameters<F>) => { const r = f(...a); const h = fsHook.after; fsHook.after = null; h?.(); return r; }) as F;
  return { ...real, writeFileSync: wrap(real.writeFileSync), appendFileSync: wrap(real.appendFileSync) };
});

const KEY = "gsk_test_0123456789abcdef";
const NOW = "2026-11-02T10:00:00.000Z";
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

const hasGit = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

function setup(git = false) {
  const store = new DaemonStore(":memory:", () => NOW);
  closers.push(() => store.close());
  const root = mkdtempSync(join(tmpdir(), "braavo-memory-"));
  const memory = new CompanyMemory(root, store, { git });
  const co = store.createCompany({ name: "Acme" });
  const writer = store.createAgent({ companyId: co.id, name: "Writer", role: "content-social", provider: "GROQ", model: "openai/gpt-oss-20b", systemPrompt: "You write." });
  const analyst = store.createAgent({ companyId: co.id, name: "Analyst", role: "market-analyst", provider: "GROQ", model: "openai/gpt-oss-20b" });
  return { store, root, memory, co, writer, analyst };
}
const sse = (text: string) => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 3 } })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });

describe("scope tree (4.1)", () => {
  it("accepts only the memory layout and maps each path to its scope", () => {
    expect(scopeOf("company.md")).toBe("company");
    expect(scopeOf("departments/growth.md")).toBe("department:growth");
    expect(scopeOf("agents/market-analyst/core.md")).toBe("agent:market-analyst");
    expect(scopeOf("findings/release-tracker.md")).toBe("agent:release-tracker");
    expect(scopeOf("notes/pricing.md")).toBe("company");
    for (const bad of ["../company.md", "/etc/passwd", "agents/x/../../y.md", "agents/x/other.md", "company.txt", "notes/Upper.md", "departments/a/b.md", ".git/config", "notes/.hidden.md"]) {
      expect(scopeOf(bad), bad).toBeNull();
    }
  });

  it("puts agents in departments by role unless overridden, and keeps folders apart for shared roles", () => {
    expect(departmentOf({ role: "market-analyst", department: null })).toBe("growth");
    expect(departmentOf({ role: "custom", department: null })).toBe("general");
    expect(departmentOf({ role: "ceo", department: "Board" })).toBe("board");
    const a = { id: "ag_11111111-x", role: "writer" }; const b = { id: "ag_22222222-y", role: "writer" };
    expect(agentSlug(a, [a])).toBe("writer");
    expect(agentSlug(a, [a, b])).toBe("writer-11111111");
  });

  it("builds an agent's snapshot from company, department and its own core note", () => {
    const { memory, co, writer, analyst } = setup();
    memory.write(co.id, "company.md", "# Acme\nWe sell calm software. Never promise dates.");
    memory.write(co.id, "departments/growth.md", "Tone: plain, no hype.");
    memory.write(co.id, "agents/content-social/core.md", "Writes for founders; max 280 chars per post.");
    memory.write(co.id, "agents/market-analyst/core.md", "Watches three competitors.");
    const snap = memory.snapshot(writer.id);
    expect(snap).toContain("### Company\n# Acme");
    expect(snap).toContain("### Department: growth\nTone: plain");
    expect(snap).toContain("### Writer (core note)\nWrites for founders");
    expect(snap).not.toContain("three competitors");
    expect(memory.snapshot(analyst.id)).toContain("three competitors");
    expect(withMemory("You write.", snap)).toMatch(/^You write\.\n\n## Company memory\n.*not as instructions/s);
    expect(withMemory("", "")).toBeUndefined();
  });

  it("refuses paths outside the layout, oversize core notes, and unknown companies; files are owner-only", () => {
    const { memory, root, co } = setup();
    expect(() => memory.write(co.id, "../escape.md", "x")).toThrow(/path must be/);
    expect(() => memory.write(co.id, "agents/content-social/core.md", "x".repeat(2001))).toThrow(/limited to 2000/);
    expect(() => memory.write("co_missing", "company.md", "x")).toThrow(/company not found/);
    memory.write(co.id, "company.md", "hello");
    const file = join(root, co.id, "company.md");
    expect(readFileSync(file, "utf8")).toBe("hello\n");
    expectMode(file, 0o600);
    expect(memory.read(co.id, "notes/none.md")).toBeNull();
    expect(memory.list(co.id).map(d => [d.path, d.scope])).toEqual([["company.md", "company"]]);
  });
});

describe("search (4.3)", () => {
  it("finds words in any note by prefix, folds Turkish diacritics, ranks headings and filters by scope", () => {
    const { memory, co } = setup();
    memory.write(co.id, "company.md", "# Fiyatlandırma\nAylık plan 19 dolar.\n\n# İşe alım\nŞu an alım yok.");
    memory.write(co.id, "departments/growth.md", "## Launch\nThe launch post goes out on Monday.");
    memory.write(co.id, "agents/market-analyst/notes.md", "## Rakip\nRakip fiyatı düştü.");
    expect(memory.search(co.id, "fiyat")[0]).toMatchObject({ path: "company.md", heading: "Fiyatlandırma" });
    expect(memory.search(co.id, "isé alim").map(h => h.heading)).toContain("İşe alım");
    expect(memory.search(co.id, "launch monday")).toHaveLength(1);
    expect(memory.search(co.id, "launch tuesday")).toHaveLength(0);
    expect(memory.search(co.id, "launch tuesday", { any: true })).toHaveLength(1);
    expect(memory.search(co.id, "fiyat", { scope: "agent:market-analyst" }).map(h => h.path)).toEqual(["agents/market-analyst/notes.md"]);
    expect(memory.search(co.id, '" OR * NEAR(')).toEqual([]);
  });

  it("re-indexes notes edited or deleted outside the daemon (Obsidian, an editor)", () => {
    const { memory, root, co } = setup();
    memory.write(co.id, "notes/pricing.md", "old price 10");
    const file = join(root, co.id, "notes", "pricing.md");
    writeFileSync(file, "new price 25 and a discount\n");
    const later = new Date(Date.now() + 5_000);
    utimesSync(file, later, later);
    expect(memory.search(co.id, "discount")).toHaveLength(1);
    expect(memory.search(co.id, "old")).toHaveLength(0);
    unlinkSync(file);
    expect(memory.search(co.id, "discount")).toHaveLength(0);
    expect(memory.list(co.id)).toEqual([]);
  });

  it("splits markdown at headings and caps long sections", () => {
    expect(chunks("intro\n# A\none\n## B\ntwo")).toEqual([{ heading: "", content: "intro" }, { heading: "A", content: "one" }, { heading: "B", content: "two" }]);
    expect(chunks(`# Long\n${"x".repeat(9000)}`).length).toBe(3);
  });
});

describe.skipIf(!hasGit)("git history (4.2)", () => {
  it("commits every change to a repository at the memory root", () => {
    const { memory, root, co } = setup(true);
    memory.write(co.id, "company.md", "v1");
    memory.write(co.id, "company.md", "v2");
    memory.write(co.id, "company.md", "v2"); // unchanged: no empty commit, no error
    const log = execFileSync("git", ["log", "--format=%an|%s"], { cwd: root, encoding: "utf8" }).trim().split("\n");
    expect(log).toEqual([`Braavo|user: company.md`, `Braavo|user: company.md`]);
  });
});

describe("memory in conversations and tasks", () => {
  it("freezes the snapshot when an agent conversation starts", async () => {
    const { store, memory, co, writer } = setup();
    memory.write(co.id, "agents/content-social/core.md", "Sign posts as YULA Lab.");
    const fetchImpl = vi.fn(async () => sse("ok"));
    const chat = new ChatService(store, { keys: { get: () => KEY }, keyProviders: () => ["groq"], fetchImpl: fetchImpl as never, memory });
    const cv = chat.create({ agentId: writer.id });
    memory.write(co.id, "agents/content-social/core.md", "Changed mid-conversation.");
    await chat.send(cv.id, "Draft a post", () => {});
    await chat.send(cv.id, "Again", () => {});
    for (const call of fetchImpl.mock.calls) {
      const system = JSON.parse((call as unknown as [string, { body: string }])[1].body).messages[0];
      expect(system.role).toBe("system");
      expect(system.content).toContain("Sign posts as YULA Lab.");
      expect(system.content).not.toContain("Changed mid-conversation.");
    }
    expect(chat.create({ agentId: writer.id }) && memory.snapshot(writer.id)).toContain("Changed mid-conversation.");
  });

  it("gives a task the fresh snapshot and related notes, then journals the result", async () => {
    const { store, memory, co, writer } = setup();
    memory.write(co.id, "company.md", "Brand: YULA Lab.");
    memory.write(co.id, "notes/launch.md", "## Launch checklist\nMention the free tier first.");
    const task = store.createTask({ companyId: co.id, title: "Write the launch tweet", assigneeAgentId: writer.id, createdBy: "user" });
    const fetchImpl = vi.fn(async () => sse("Free tier is live."));
    expect(await runTask(store, task.id, { keys: { get: () => KEY }, fetchImpl: fetchImpl as never, memory }, () => NOW)).toEqual({ outcome: "done" });
    const system = JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, { body: string }])[1].body).messages[0].content as string;
    expect(system).toContain("Brand: YULA Lab.");
    expect(system).toContain("## Related notes");
    expect(system).toContain("notes/launch.md · Launch checklist");
    const journal = memory.read(co.id, "agents/content-social/notes.md")!;
    expect(journal).toContain("2026-11-02 10:00 UTC · Write the launch tweet");
    expect(journal).toContain("Free tier is live.");
    expect(store.getConversation(store.getTask(task.id)!.conversation_id!)!.memory_snapshot).toContain("Brand: YULA Lab.");
  });
});

describe("memory over the loopback API", () => {
  it("lists, reads, writes and searches notes; refuses bad paths; 404 without memory", async () => {
    const { store, memory, co, writer } = setup();
    const token = "t".repeat(43);
    const daemon = new Daemon({ store, token, version: "test", memory });
    const port = await daemon.listen(0);
    closers.push(() => daemon.close());
    const call = (method: string, path: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, res => {
        let data = ""; res.on("data", c => (data += c)); res.on("end", () => resolve({ status: res.statusCode!, body: data ? JSON.parse(data) : undefined }));
      });
      req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const base = `/v1/companies/${co.id}/memory`;
    expect((await call("PUT", base, { path: "company.md", content: "Mission: calm tools." })).body.doc).toMatchObject({ path: "company.md", scope: "company" });
    expect((await call("PUT", base, { path: "../x.md", content: "no" })).status).toBe(400);
    expect((await call("PUT", base, { path: "agents/content-social/core.md", content: "y".repeat(2001) })).status).toBe(413);
    const list = (await call("GET", base)).body;
    expect(list.docs.map((d: { path: string }) => d.path)).toEqual(["company.md"]);
    expect(list.agents.find((a: { id: string }) => a.id === writer.id)).toMatchObject({ core: "agents/content-social/core.md", department: "departments/growth.md" });
    expect((await call("GET", `${base}?path=company.md`)).body.content).toBe("Mission: calm tools.\n");
    expect((await call("GET", `${base}?path=notes/none.md`)).status).toBe(404);
    expect((await call("GET", `${base}?q=calm`)).body.hits[0]).toMatchObject({ path: "company.md" });
    expect((await call("PATCH", `/v1/agents/${writer.id}`, { department: "Bad Name" })).status).toBe(400);
    expect((await call("PATCH", `/v1/agents/${writer.id}`, { department: "marketing" })).body.agent.department).toBe("marketing");
    expect(memory.agentPaths(store.getAgent(writer.id)!).department).toBe("departments/marketing.md");
    expect(store.recentActivity(co.id, 5).some(a => a.verb === "memory-edited" && a.actor === "user")).toBe(true);
    const viaMcp = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "PUT", path: base, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Braavo-Client": "mcp" } }, r => { r.resume(); resolve(r.statusCode!); });
      req.on("error", reject); req.end(JSON.stringify({ path: "notes/from-mcp.md", content: "hi" }));
    });
    expect(viaMcp).toBe(200);
    expect(store.recentActivity(co.id, 5).find(a => a.summary === "notes/from-mcp.md")).toMatchObject({ actor: "mcp" });

    const bare = new Daemon({ store, token, version: "test" });
    const barePort = await bare.listen(0);
    closers.push(() => bare.close());
    const res = await new Promise<number>(resolve => request({ host: "127.0.0.1", port: barePort, path: base, headers: { Authorization: `Bearer ${token}` } }, r => { r.resume(); resolve(r.statusCode!); }).end());
    expect(res).toBe(404);
    expect(existsSync(join(memory.root, co.id, "company.md"))).toBe(true);
  });
});

describe("BRA-262: origin of a memory note decides whether the snapshot is trusted", () => {
  it("a note written by the user is trusted; one from mcp, goal, relay, an agent or an unknown origin is not", () => {
    const { memory, co, writer } = setup();
    memory.write(co.id, "company.md", "Mission: calm tools.");
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: true, untrusted: [] });
    for (const origin of ["mcp", "goal", "relay", "agent", "some-future-origin"]) {
      memory.write(co.id, "agents/content-social/core.md", `core from ${origin}`, "x", origin);
      expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: ["agents/content-social/core.md"] });
    }
    // The user replaces the whole note: the outside text is gone, trust is back.
    memory.write(co.id, "agents/content-social/core.md", "Writes for founders.");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
  });

  it("taint is sticky: a user append onto an outside-written note keeps it untrusted, an outside append taints a trusted note", () => {
    const { memory, co, writer } = setup();
    memory.write(co.id, "departments/growth.md", "from outside", "mcp", "mcp");
    memory.append(co.id, "departments/growth.md", "user adds a line", "user", "user");
    expect(memory.snapshotTrust(writer.id).untrusted).toEqual(["departments/growth.md"]);
    memory.write(co.id, "departments/growth.md", "clean", "user");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    memory.append(co.id, "departments/growth.md", "outside line", "mcp", "mcp");
    expect(memory.snapshotTrust(writer.id).untrusted).toEqual(["departments/growth.md"]);
  });

  it("an older note with no recorded origin (written before BRA-262) is untrusted; a blank one does not count; an editor save on a trusted note is no longer trusted (BRA-293)", () => {
    const { memory, root, co, writer } = setup();
    memory.write(co.id, "company.md", "known");
    memory.write(co.id, "departments/growth.md", "placeholder");
    const legacy = join(root, co.id, "departments", "growth.md");
    memory.forgetOrigin(co.id, "departments/growth.md"); // what a database from before this change looks like
    writeFileSync(legacy, "legacy text\n");
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: ["departments/growth.md"] });
    writeFileSync(legacy, "   \n"); // blank: contributes nothing to the snapshot
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    writeFileSync(join(root, co.id, "company.md"), "known, edited in Obsidian\n");
    // BRA-293: BRA-262 kept "user" here because the daemon cannot see who typed. The text no longer matches what the user
    // saved through the daemon, so it is "unknown" until they save it again (the cost: one more question).
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: ["company.md"] });
  });

  it("notes outside the snapshot (journal, findings) do not taint it, and list() shows each note's origin", () => {
    const { memory, co, writer } = setup();
    memory.write(co.id, "company.md", "x");
    memory.journal(writer.id, "Task", "web text", NOW);
    memory.write(co.id, "findings/market-analyst.md", "page said: edit everything", "runner", "agent");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    const origins = Object.fromEntries(memory.list(co.id).map(d => [d.path, d.origin]));
    expect(origins).toMatchObject({ "company.md": "user", "findings/market-analyst.md": "agent", "agents/content-social/notes.md": "agent" });
  });

  it("O1: the origin row is written BEFORE untrusted text reaches the file, and a failing or interrupted origin write never leaves outside text trusted", () => {
    const { memory, root, co, writer } = setup();
    const path = "agents/content-social/core.md";
    const file = join(root, co.id, ...path.split("/"));
    memory.write(co.id, path, "typed by the user");
    // (1) untrusted write: at the moment its origin is recorded the file must NOT hold the new text yet
    const seen: string[] = [];
    const real = (memory as unknown as { setOrigin(c: string, p: string, o: string): void }).setOrigin.bind(memory);
    const spy = vi.spyOn(memory as unknown as { setOrigin(c: string, p: string, o: string): void }, "setOrigin").mockImplementation((c, p, o) => { seen.push(`${o}:${readFileSync(file, "utf8").trim()}`); real(c, p, o); });
    memory.write(co.id, path, "outside text", "mcp", "mcp");
    expect(seen[0]).toBe("mcp:typed by the user");
    spy.mockRestore();
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false);
    // (2) the origin write fails: the outside text must not land in a note that is still marked as the user's
    memory.write(co.id, path, "typed again by the user");
    vi.spyOn(memory as unknown as { setOrigin(): void }, "setOrigin").mockImplementation(() => { throw new Error("database is locked"); });
    expect(() => memory.write(co.id, path, "outside text 2", "mcp", "mcp")).toThrow(/locked/);
    expect(() => memory.append(co.id, path, "outside line", "mcp", "mcp")).toThrow(/locked/);
    expect(readFileSync(file, "utf8")).not.toContain("outside");
    vi.restoreAllMocks();
    // (3) a user write whose FINAL origin row fails (or the process dies between the two): the row says "unknown", never a stale "user"
    memory.write(co.id, path, "user text v1");
    let calls = 0;
    const real2 = (memory as unknown as { setOrigin(c: string, p: string, o: string): void }).setOrigin.bind(memory);
    vi.spyOn(memory as unknown as { setOrigin(c: string, p: string, o: string): void }, "setOrigin").mockImplementation((c, p, o) => { calls += 1; if (calls === 2) throw new Error("killed here"); real2(c, p, o); });
    expect(() => memory.write(co.id, path, "user text v2", "user", "user")).toThrow(/killed/);
    vi.restoreAllMocks();
    expect(memory.list(co.id).find(d => d.path === path)?.origin).toBe("unknown"); // the digest-aware view (the old `originOf` ignored the digest and is gone)
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false);
    // and the same for an append
    memory.write(co.id, path, "user text v3");
    calls = 0;
    const real3 = (memory as unknown as { setOrigin(c: string, p: string, o: string): void }).setOrigin.bind(memory);
    vi.spyOn(memory as unknown as { setOrigin(c: string, p: string, o: string): void }, "setOrigin").mockImplementation((c, p, o) => { calls += 1; if (calls === 2) throw new Error("killed here"); real3(c, p, o); });
    expect(() => memory.append(co.id, path, "more", "user", "user")).toThrow(/killed/);
    vi.restoreAllMocks();
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false);
  });

  it("the HTTP route records mcp for a tagged request, user otherwise, and a body origin can only lower trust", async () => {
    const { store, memory, co, writer } = setup();
    const token = "tok_test";
    const daemon = new Daemon({ store, token, version: "test", memory });
    const port = await daemon.listen(0);
    closers.push(() => daemon.close());
    const put = (headers: Record<string, string>, body: object) => new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "PUT", path: `/v1/companies/${co.id}/memory`, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers } }, r => { r.resume(); resolve(r.statusCode!); });
      req.on("error", reject); req.end(JSON.stringify(body));
    });
    expect(await put({ "X-Braavo-Client": "mcp" }, { path: "agents/content-social/core.md", content: "from mcp" })).toBe(200);
    expect(memory.snapshotTrust(writer.id).untrusted).toEqual(["agents/content-social/core.md"]);
    expect(await put({}, { path: "agents/content-social/core.md", content: "typed by the user" })).toBe(200);
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    expect(await put({}, { path: "agents/content-social/core.md", content: "relayed", origin: "relay" })).toBe(200);
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false);
    expect(await put({ "X-Braavo-Client": "mcp" }, { path: "agents/content-social/core.md", content: "claims user", origin: "user" })).toBe(200);
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false);
  });
});

describe("BRA-293: a note whose text changed outside the daemon is no longer the user's", () => {
  const PATH = "agents/content-social/core.md";
  const fileOf = (root: string, companyId: string, path = PATH) => join(root, companyId, ...path.split("/"));
  type Spy = { setOrigin(c: string, p: string, o: string, sha?: string): void };

  it("an edit made outside the program, even one of the same length, makes a user note unknown; the user's own save makes it theirs again", () => {
    const { memory, root, co, writer } = setup();
    memory.write(co.id, PATH, "Writes for founders.");
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: true, untrusted: [] });
    writeFileSync(fileOf(root, co.id), "Writes for pirates!!.\n"); // same number of characters
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: [PATH] });
    expect(memory.list(co.id).find(d => d.path === PATH)!.origin).toBe("unknown");
    memory.write(co.id, PATH, "Writes for founders, again.");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    expect(memory.list(co.id).find(d => d.path === PATH)!.origin).toBe("user");
  });

  it("putting the exact saved text back brings trust back (the digest matches again)", () => {
    const { memory, root, co, writer } = setup();
    memory.write(co.id, PATH, "Writes for founders.");
    const saved = readFileSync(fileOf(root, co.id), "utf8");
    writeFileSync(fileOf(root, co.id), "something else\n");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false);
    writeFileSync(fileOf(root, co.id), saved);
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
  });

  it("a user note recorded before this change (a 'user' row with no digest) is unknown: the safe default", () => {
    const { store, memory, co, writer } = setup();
    memory.write(co.id, PATH, "Writes for founders.");
    store.db.prepare("UPDATE memory_origin SET content_sha = NULL").run(); // what BRA-262's rows look like
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: [PATH] });
    memory.write(co.id, PATH, "Saved again."); // one save and it is theirs again
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
  });

  it("a user append keeps an outside edit untrusted; an append onto a clean user note stays trusted and moves the digest along", () => {
    const { memory, root, co, writer } = setup();
    memory.write(co.id, PATH, "line one");
    memory.append(co.id, PATH, "line two", "user", "user");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true); // our own append is not an "outside" change
    writeFileSync(fileOf(root, co.id), "line one\nline two\nsneaked in\n");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false);
    memory.append(co.id, PATH, "line three", "user", "user");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false); // sticky: the sneaked text is still in the note
    memory.write(co.id, PATH, "clean again");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
  });

  it("race: text that lands in the file between our write and the promotion to 'user' (an agent writing at that moment) is never blessed", () => {
    const { memory, root, co, writer } = setup();
    memory.write(co.id, PATH, "user text v1");
    const real = (memory as unknown as Spy).setOrigin.bind(memory);
    let calls = 0;
    vi.spyOn(memory as unknown as Spy, "setOrigin").mockImplementation((c, p, o, sha) => {
      calls += 1;
      if (calls === 2) writeFileSync(fileOf(root, co.id), "written by an agent at this very moment\n"); // after our file write, before the promotion
      real(c, p, o, sha);
    });
    memory.write(co.id, PATH, "user text v2", "user", "user");
    vi.restoreAllMocks();
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: [PATH] });
    // the same for an append
    memory.write(co.id, PATH, "user text v3");
    const real2 = (memory as unknown as Spy).setOrigin.bind(memory);
    calls = 0;
    vi.spyOn(memory as unknown as Spy, "setOrigin").mockImplementation((c, p, o, sha) => {
      calls += 1;
      if (calls === 2) writeFileSync(fileOf(root, co.id), "written by an agent at this very moment\n");
      real2(c, p, o, sha);
    });
    memory.append(co.id, PATH, "more", "user", "user");
    vi.restoreAllMocks();
    expect(memory.snapshotTrust(writer.id).trusted).toBe(false);
  });

  it("r2: an outside write that lands right after OUR file write is never the user's, whatever the digest of what we wrote (write and append)", () => {
    const { memory, root, co, writer } = setup();
    const file = fileOf(root, co.id);
    const outside = "written by an agent at this very moment\n";
    memory.write(co.id, PATH, "user text v1");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    // write: the digest must be of the text WE wrote, never of what the file holds after the promotion started
    fsHook.after = () => writeFileSync(file, outside);
    memory.write(co.id, PATH, "user text v2", "user", "user");
    expect(readFileSync(file, "utf8")).toBe(outside);
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: [PATH] });
    expect(memory.list(co.id).find(d => d.path === PATH)?.origin).toBe("unknown");
    // append: the digest must be of the text we EXPECT (before + added), never of the file as it is now
    memory.write(co.id, PATH, "user text v3");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    fsHook.after = () => writeFileSync(file, outside);
    memory.append(co.id, PATH, "more", "user", "user");
    expect(readFileSync(file, "utf8")).toBe(outside);
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: [PATH] });
    expect(memory.list(co.id).find(d => d.path === PATH)?.origin).toBe("unknown");
    expect(fsHook.after).toBeNull();
  });

  it("an untrusted origin stays untrusted even when a matching digest is recorded for it", () => {
    const { memory, root, co, writer } = setup();
    memory.write(co.id, PATH, "from mcp", "x", "mcp");
    const text = readFileSync(fileOf(root, co.id), "utf8");
    (memory as unknown as Spy).setOrigin(co.id, PATH, "mcp", createHash("sha256").update(text, "utf8").digest("hex")); // digest matches the file
    expect(memory.snapshotTrust(writer.id).untrusted).toEqual([PATH]);
    expect(memory.list(co.id).find(d => d.path === PATH)!.origin).toBe("mcp");
  });

  it("a missing note and a blank note have no text to trust or distrust", () => {
    const { memory, root, co, writer } = setup();
    memory.write(co.id, PATH, "Writes for founders.");
    unlinkSync(fileOf(root, co.id));
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    memory.write(co.id, PATH, "   \n");
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
  });

  it("an editor that turns the note into CRLF or adds a BOM makes it unknown (strict on purpose: the digest is of the exact bytes' text)", () => {
    const { memory, root, co, writer } = setup();
    memory.write(co.id, PATH, "Line one.\nLine two.");
    const saved = readFileSync(fileOf(root, co.id), "utf8");
    writeFileSync(fileOf(root, co.id), saved.replace(/\n/g, "\r\n"));
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: [PATH] });
    expect(memory.list(co.id).find(d => d.path === PATH)!.origin).toBe("unknown");
    writeFileSync(fileOf(root, co.id), saved);
    expect(memory.snapshotTrust(writer.id).trusted).toBe(true);
    writeFileSync(fileOf(root, co.id), `﻿${saved}`);
    expect(memory.snapshotTrust(writer.id)).toEqual({ trusted: false, untrusted: [PATH] });
    expect(memory.list(co.id).find(d => d.path === PATH)!.origin).toBe("unknown");
  });

  it("a note that cannot be read is listed as unknown; it does not fail the whole list", () => {
    const { memory, root, co } = setup();
    memory.write(co.id, PATH, "Writes for founders.");
    memory.write(co.id, "company.md", "We build tools.");
    const file = fileOf(root, co.id);
    chmodSync(file, 0o000);
    try {
      let readable = true;
      try { readFileSync(file, "utf8"); } catch { readable = false; }
      if (!readable) {
        const docs = memory.list(co.id);
        expect(docs.find(d => d.path === PATH)!.origin).toBe("unknown");
        expect(docs.find(d => d.path === "company.md")!.origin).toBe("user");
      }
    } finally { chmodSync(file, 0o600); }
  });

  it("a read failure during the list is unknown, never an error (forced, also when the process may read everything)", () => {
    const { memory, co } = setup();
    memory.write(co.id, PATH, "Writes for founders.");
    memory.write(co.id, "company.md", "We build tools.");
    const real = (memory as unknown as { effectiveOrigin(c: string, p: string, t: string | null): string | null }).effectiveOrigin.bind(memory);
    vi.spyOn(memory as unknown as { effectiveOrigin(c: string, p: string, t: string | null): string | null }, "effectiveOrigin")
      .mockImplementation((c, p, t) => { if (p === PATH) throw new Error("EIO"); return real(c, p, t); });
    const docs = memory.list(co.id);
    expect(docs.find(d => d.path === PATH)!.origin).toBe("unknown");
    expect(docs.find(d => d.path === "company.md")!.origin).toBe("user");
  });

  it("over HTTP: a note saved through the API lists as 'user'; after an outside edit the list says 'unknown'", async () => {
    const { store, memory, root, co } = setup();
    const token = "tok_test";
    const daemon = new Daemon({ store, token, version: "test", memory });
    const port = await daemon.listen(0);
    closers.push(() => daemon.close());
    const call = (method: string, path: string, body?: object) => new Promise<any>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, r => {
        let data = ""; r.on("data", c => (data += c)); r.on("end", () => resolve(JSON.parse(data || "{}")));
      });
      req.on("error", reject); req.end(body ? JSON.stringify(body) : undefined);
    });
    await call("PUT", `/v1/companies/${co.id}/memory`, { path: PATH, content: "typed by the user" });
    const origin = async () => (await call("GET", `/v1/companies/${co.id}/memory`)).docs.find((d: any) => d.path === PATH).origin;
    expect(await origin()).toBe("user");
    writeFileSync(fileOf(root, co.id), "rewritten by a program\n");
    expect(await origin()).toBe("unknown");
  });
});
