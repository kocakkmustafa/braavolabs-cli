import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { DaemonStore } from "../store";
import { ApprovalCenter, type ApprovalInfo } from "../workers";
import { RelayApprovals, type ApprovalRelayBridge } from "../relay-approval";
import { hiddenOf, hiddenOfText, markerText, SERVER_REDACT_MIRROR } from "../approval-hidden";
import { redact } from "../../forge/relay-protocol";
import { setLocale } from "../../forge/locale";
import { SHORT_TMP } from "../../test-support/platform";

// BRA-339: when the text shown on the phone hides something (the bridge filter changed it, the server filter would, or it was cut to a limit),
// the phone is TOLD (a marker at the very end) and that request can no longer be approved from the phone (reject stays open).
// The rule is computed from the RAW request, again at decision time; nothing the phone sends is trusted.

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); setLocale("en"); });

class FakeBridge implements ApprovalRelayBridge {
  requests: Array<{ actionId: string; kind: string; text: string }> = [];
  audits: string[] = [];
  getSessionId() { return "sess-1234567890"; }
  async emitApprovalRequest(actionId: string, kind: string, text: string) { this.requests.push({ actionId, kind, text }); }
  async emitAudit(text: string) { this.audits.push(text); }
}

function setup() {
  const store = new DaemonStore(":memory:");
  closers.push(() => store.close());
  const workdir = mkdtempSync(join(SHORT_TMP, "b339"));
  writeFileSync(join(workdir, "notes.md"), "old\n");
  const co = store.createCompany({ name: "Acme" });
  const created = store.createAgent({ companyId: co.id, name: "Codex", role: "engineer", provider: "ACP", model: "codex", engine: "codex" });
  store.setWorker(created.id, { workdir, approvalPolicy: "ask" });
  const agent = store.getAgent(created.id)!;
  const center = new ApprovalCenter(store);
  const bridge = new FakeBridge();
  const relay = new RelayApprovals(center, bridge);
  const ask = (req: { id: string; title: string; tool: string; paths: string[] }) => center.ask(agent, null, req);
  const pendingId = () => store.listApprovals(co.id)[0].id;
  const infoOf = (id: string) => (relay as unknown as { mirrored: Map<string, { info: ApprovalInfo; local: boolean }> }).mirrored.get(id)!;
  return { store, workdir, center, bridge, relay, ask, pendingId, infoOf };
}

const EN_MARKER = (n: number) => `[${n} characters hidden; see it on your computer]`;
const EN_MARKER_NO_COUNT = "[characters hidden; see it on your computer]";
const auditLine = (title: string, tool: string, id: string, paths: string[] = []) => `Approve on your computer: ${title}${paths.length ? ` · ${paths.join(", ")}` : ""} (${tool}). Run: braavo company approve ${id.slice(0, 11)}`;

interface Row { id: string; title: string; hidden: boolean; n: number }
const rows = JSON.parse(readFileSync(join(__dirname, "fixtures", "hidden-inputs-339.json"), "utf8")) as Row[];

describe("BRA-339 T1/T2: every input of the survey table (shell kind: audit line)", () => {
  it.each(rows.map(r => [r.id, r] as const))("execute · %s", async (_id, r) => {
    const { bridge, relay, ask, pendingId } = setup();
    const answer = ask({ id: "t", title: r.title, tool: "execute", paths: [] });
    const id = pendingId();
    expect(bridge.requests).toHaveLength(0);
    expect(bridge.audits).toEqual([auditLine(r.title, "execute", id) + (r.hidden ? ` ${EN_MARKER(r.n)}` : "")]);
    expect(await relay.remote(id, "allow")).toBe("local-only");
    expect(await relay.remote(id, "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject" });
  });
});

describe("BRA-339 T3/T4: the same inputs as a request a phone could approve (fetch, no path)", () => {
  it.each(rows.map(r => [r.id, r] as const))("fetch · %s", async (_id, r) => {
    const { bridge, relay, ask, pendingId } = setup();
    const answer = ask({ id: "t", title: r.title, tool: "fetch", paths: [] });
    const id = pendingId();
    if (r.hidden) {
      expect(bridge.requests).toHaveLength(0); // no card with an Allow button
      expect(bridge.audits).toEqual([auditLine(r.title, "fetch", id) + ` ${EN_MARKER(r.n)}`]);
      expect(await relay.remote(id, "allow")).toBe("local-only");
      expect(await relay.remote(id, "reject")).toBe("settled");
      expect(await answer).toMatchObject({ decision: "reject" });
    } else {
      expect(bridge.audits).toEqual([]);
      expect(bridge.requests).toHaveLength(1);
      expect(bridge.requests[0].text).toBe(`Codex asks to use fetch: ${r.title}. It waits until you decide.`); // byte for byte the old text
      expect(await relay.remote(id, "allow")).toBe("settled");
      expect(await answer).toMatchObject({ decision: "allow" });
    }
  });
});

describe("BRA-339 (2): 31 characters are shown, 32 are hidden", () => {
  // A word counts with the punctuation stuck to it ("." ends the card line), so the word here is followed by a space.
  it("31 → not hidden, approvable, text as it was", async () => {
    const { bridge, relay, ask, pendingId } = setup();
    const title = "x".repeat(31) + " ok";
    const answer = ask({ id: "t", title, tool: "fetch", paths: [] });
    expect(bridge.requests[0].text).toBe(`Codex asks to use fetch: ${title}. It waits until you decide.`);
    expect(await relay.remote(pendingId(), "allow")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "allow" });
  });
  it("32 → hidden (N = 32), audit line with the marker, phone approve refused", async () => {
    const { bridge, relay, ask, pendingId } = setup();
    const title = "x".repeat(32) + " ok";
    const answer = ask({ id: "t", title, tool: "fetch", paths: [] });
    const id = pendingId();
    expect(bridge.requests).toHaveLength(0);
    expect(bridge.audits).toEqual([auditLine(title, "fetch", id) + ` ${EN_MARKER(32)}`]);
    expect(await relay.remote(id, "allow")).toBe("local-only");
    await relay.remote(id, "reject"); await answer;
  });
  it("a read inside a short folder with a short path is still approvable from the phone, text as it was", async () => {
    const { bridge, relay, ask, pendingId } = setup();
    const answer = ask({ id: "t", title: "Read notes.md", tool: "read", paths: ["notes.md"] });
    expect(bridge.requests[0].text).toBe("Codex asks to use read: Read notes.md · notes.md. It waits until you decide.");
    expect(await relay.remote(pendingId(), "allow")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "allow" });
  });
});

// The server's own filter (platform/packages/api/src/modules/relay/protocol.ts:60-62, origin/main 2026-12-06), written out here apart from production code.
const SERVER_ORACLE: RegExp[] = [/sk-[A-Za-z0-9_-]{10,}/g, /Bearer\s+[A-Za-z0-9._-]{10,}/gi, /(?<![A-Za-z0-9._-])[A-Za-z0-9._-]{32,}(?![A-Za-z0-9._-])/g];
const serverChanges = (s: string) => SERVER_ORACLE.some(p => s.replace(p, "«redacted»") !== s);
function rng(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; }
function randomStrings(count: number, seed: number): string[] {
  const r = rng(seed);
  const parts = ["a", "b", "Z", "7", "/", ".", "-", "_", "+", "=", " ", ", ", "~", "@", "'", "sk-", "Bearer ", "«", "usr", "local", "node_modules", "x".repeat(10), "q".repeat(31), "w".repeat(32), "\n"];
  return Array.from({ length: count }, () => Array.from({ length: 1 + Math.floor(r() * 40) }, () => parts[Math.floor(r() * parts.length)]).join(""));
}

describe("BRA-339 (3)/(4): the server filter mirror", () => {
  it("the mirror is the platform's three patterns, exactly", () => {
    expect(SERVER_REDACT_MIRROR.map(p => p.source + "/" + p.flags)).toEqual(SERVER_ORACLE.map(p => p.source + "/" + p.flags));
  });
  it("property (2400 seeded strings): whenever the server filter would change a text, the rule says hidden", () => {
    let serverHits = 0;
    for (const s of randomStrings(2400, 339)) {
      if (serverChanges(s)) { serverHits += 1; expect(hiddenOfText(s).hidden, s).toBe(true); }
      else if (redact(s) === s) expect(hiddenOfText(s).hidden, s).toBe(false); // neither filter touches it: not hidden
    }
    expect(serverHits).toBeGreaterThan(200); // the generator really exercises the pattern
  });
  it("no text exists that only the server catches: the bridge's own rule covers every server hit (so the mirror adds nothing today; it stays as a guard)", () => {
    for (const s of randomStrings(6000, 3390)) if (serverChanges(s)) expect(redact(s) !== s, s).toBe(true);
  });
  it("a server pattern that the bridge does not have still makes the text hidden (the mirror is wired in)", () => {
    expect(hiddenOfText("zzz", 0, false, [/zz+/g]).hidden).toBe(true);
    expect(hiddenOfText("zzz").hidden).toBe(false);
  });
});

describe("BRA-339 (5)/T2: a request longer than the limit is hidden; the marker is last and whole", () => {
  it("a read with 60 paths (>600 characters): hidden, N = the characters cut, marker after the cut", async () => {
    const { bridge, relay, ask, pendingId } = setup();
    const paths = Array.from({ length: 60 }, (_v, i) => `src/dir/file-${String(i).padStart(2, "0")}.ts`);
    const title = "Read many files";
    const full = `${title} · ${paths.join(", ")}`;
    const answer = ask({ id: "t", title, tool: "read", paths });
    const id = pendingId();
    expect(full.length).toBeGreaterThan(600);
    expect(bridge.requests).toHaveLength(0);
    const line = bridge.audits[0];
    expect(line.endsWith(EN_MARKER(full.length - 600))).toBe(true);
    expect(line).toBe(`Approve on your computer: ${full.slice(0, 600)} (read). Run: braavo company approve ${id.slice(0, 11)} ${EN_MARKER(full.length - 600)}`);
    expect(await relay.remote(id, "allow")).toBe("local-only");
    await relay.remote(id, "reject"); await answer;
  });
  it("a very long extra text cannot cut the marker off (the line is short enough for it to stay)", async () => {
    const { bridge, ask, pendingId, relay } = setup();
    const title = "t".repeat(299) + " " + "u".repeat(10);
    const answer = ask({ id: "t", title, tool: "execute", paths: Array.from({ length: 80 }, (_v, i) => `a/${i}`) });
    const id = pendingId();
    expect(bridge.audits[0].length).toBeLessThanOrEqual(4000);
    expect(bridge.audits[0].endsWith("]")).toBe(true);
    expect(bridge.audits[0]).toMatch(/characters hidden; see it on your computer\]$/);
    await relay.remote(id, "reject"); await answer;
  });
});

describe("BRA-339 (6)/T3: the decision recomputes the rule from the raw request", () => {
  it("a request that was mirrored as 'not hidden' (even with local=false) but whose raw request is hidden: phone approve refused, phone reject works", async () => {
    const { store, bridge, relay, ask, pendingId, infoOf } = setup();
    const answer = ask({ id: "t", title: "Fetch short", tool: "fetch", paths: [] });
    const id = pendingId();
    expect(bridge.requests).toHaveLength(1); // shown as a card, as before
    const entry = infoOf(id);
    entry.local = false;
    (entry.info as { title: string }).title = "y".repeat(40); // the raw request is hidden now
    expect(await relay.remote(id, "allow")).toBe("local-only");
    expect(store.getApproval(id)!.status).toBe("pending");
    expect(bridge.audits.at(-1)).toMatch(/Approval refused: approve this on your computer/);
    expect(await relay.remote(id, "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject" });
  });
  it("a phone reject works on every hidden request, and nothing the phone sends is looked at", async () => {
    const { relay, ask, pendingId } = setup();
    const answer = ask({ id: "t", title: "z".repeat(50), tool: "fetch", paths: [] });
    expect(await relay.remote(pendingId(), "reject")).toBe("settled");
    expect(await answer).toMatchObject({ decision: "reject" });
  });
});

describe("BRA-339 (7): a destructive kind that hides something carries the marker too", () => {
  it("delete of a long path", async () => {
    const { bridge, relay, ask, pendingId } = setup();
    const path = "/home/user/projects/" + "d".repeat(40);
    const answer = ask({ id: "t", title: "Delete it", tool: "delete", paths: [path] });
    const id = pendingId();
    expect(bridge.audits).toEqual([auditLine("Delete it", "delete", id, [path]) + ` ${EN_MARKER(path.length)}`]);
    await relay.remote(id, "reject"); await answer;
  });
});

describe("BRA-339 (9): the marker passes the bridge filter unchanged, in every language, and always fits", () => {
  for (const loc of ["en", "tr", "es-419", "pt-BR", "de", "fr", "ja", "ar", "it", "id", "ko", "pl", "hi", "zh-Hans"] as const) {
    it(`marker · ${loc}`, () => {
      setLocale(loc);
      for (const n of [0, 1, 32, 600, 99999, 123456789, null]) {
        const m = markerText(n);
        expect(m.length, `${loc} ${n}`).toBeGreaterThan(5);
        expect(m.length).toBeLessThanOrEqual(80);
        expect(redact(m)).toBe(m);
      }
      if (loc === "en") { expect(markerText(12)).toBe(EN_MARKER(12)); expect(markerText(null)).toBe(EN_MARKER_NO_COUNT); }
      if (loc === "tr") expect(markerText(12)).toBe("[12 karakter gizlendi; bilgisayarınızda görün]");
    });
  }
});

describe("BRA-339 safe-side notes", () => {
  it("(a word followed by the card's closing dot counts with it: 31 characters + '.' are 32)", () => {
    expect(hiddenOfText("x".repeat(31) + ". It is rejected").hidden).toBe(true);
    expect(hiddenOfText("x".repeat(30) + ". It is rejected").hidden).toBe(false);
  });
  it("(T1 throws) a request the rule cannot read counts as hidden, with no number; the phone approve is refused", async () => {
    const { relay, ask, pendingId, infoOf } = setup();
    const answer = ask({ id: "t", title: "Fetch short", tool: "fetch", paths: [] });
    const id = pendingId();
    const info = infoOf(id).info;
    Object.defineProperty(info, "agentName", { get() { throw new Error("unreadable"); } }); // only the phone text reads it
    expect(hiddenOf(info)).toEqual({ hidden: true, n: null });
    expect(await relay.remote(id, "allow")).toBe("local-only");
    await relay.remote(id, "reject"); await answer;
  });
  it("(title of exactly 300 characters: it may have been cut upstream) hidden, marker without a number", async () => {
    const { bridge, relay, ask, pendingId } = setup();
    const title = "ab ".repeat(100); // 300 characters, no long run
    const answer = ask({ id: "t", title, tool: "fetch", paths: [] });
    const id = pendingId();
    expect(bridge.requests).toHaveLength(0);
    expect(bridge.audits[0].endsWith(` ${EN_MARKER_NO_COUNT}`)).toBe(true);
    expect(await relay.remote(id, "allow")).toBe("local-only");
    await relay.remote(id, "reject"); await answer;
  });
  it("(a title of 299 characters with no long run) not hidden", () => {
    expect(hiddenOfText("ab ".repeat(99) + "ab", 0, false).hidden).toBe(false);
  });
});
