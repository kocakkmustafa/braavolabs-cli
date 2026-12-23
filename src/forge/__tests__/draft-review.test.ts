import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftState } from "../../daemon/draft-state";
import { draftReviewCommand } from "../draft-review";
import { draftHoldsSecret } from "../run-chat";
import { draftReviewRows } from "../locale-draft-review";

// The whole command against a stand-in for the platform's routes (approval/artifact-review.md): password, pairing, publish, poll, abort.
const api = "https://braavolabs.com/api/v1";
const handle = "19".repeat(32);
const qrText = "BRAAVO-PAIR|1|" + "ab".repeat(32);
const fingerprint = "bafa52ea561cd9d79975130a8e818c06ddf4ae3d82b108c561caf1aa11ffeb33";
const pairing = ["PAIR", "REVIEW", fingerprint, "APPROVE", "fresh", "CHECK"];
const text = "1. Read\n2. Sign ğ\n";
const digest = createHash("sha256").update(text).digest("hex");
let dirs: string[];
beforeEach(() => { dirs = ["cfg", "work", "file"].map(n => mkdtempSync(join(tmpdir(), "kod07-" + n + "-"))); });
afterEach(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

function fixture(answers = ["first", ...pairing], body = text) {
  const [config, work, files] = dirs;
  const file = join(files, "plan.txt");
  writeFileSync(file, body);
  const store = draftState(config, work, "feature");
  const revision = store.begin("PLAN");
  store.finish("PLAN", revision, body);
  const approvalId = randomUUID();
  const now = Date.now();
  const row = { deviceId: "phone3", keyId: "key3", fingerprint, intentId: "45".repeat(32), expiresAtMs: now + 120_000 };
  const server = { published: undefined as undefined | string, decision: undefined as undefined | "APPROVED" | "REJECTED" | "INVALIDATED",
    publish: undefined as undefined | (() => Response), workflow: 200, onAbort: () => {}, onCall: (_op: string) => {}, down: false, revision };
  const calls: { op: string; body: any; headers: any }[] = [];
  const denied = () => Response.json({ error: "denied" }, { status: 403 });
  const replies: Record<string, (body: any) => Response> = {
    "pairing-session": () => Response.json({ handle }, { status: 201 }),
    issue: () => Response.json({ qrText, link: "braavolabs://pair/v1#" + "ab".repeat(32), expiresAtMs: row.expiresAtMs }),
    review: () => Response.json(row),
    decide: () => Response.json({ decision: "APPROVE", validUntil: Date.now() + 50_000 }),
    status: () => Response.json({ ...row, expiresAtMs: now + 250_000 }),
    "pipe-1": () => Response.json({ id: "pipe-1" }, { status: server.workflow }),
    publish: body => { if (server.publish) return server.publish(); server.published = body.draft.revision; return Response.json({ approvalId }); },
    outcome: () => {
      const base = { version: "artifact-review.v1", approvalId, revision: server.revision, executes: false, decision: server.decision };
      return !server.decision ? denied() : Response.json(server.decision === "INVALIDATED" ? { ...base, committed: false }
        : { ...base, committed: true, receiptRef: "ab".repeat(16), decidedAtMs: now });
    },
    abort: body => {
      server.onAbort();
      if (body.revision !== server.published) return denied();
      server.decision ??= "INVALIDATED";
      return Response.json({ aborted: true });
    },
  };
  const said: string[] = [], printed: any[] = [];
  const wait = vi.fn(async () => {});
  const run = (argv = ["--draft-review", "feature", work, "PLAN", revision, "pipe-1", file]) => draftReviewCommand(argv, {
    cfg: { apiUrl: api, token: "test" } as never, config, env: { BRAAVO_ARTIFACT_REVIEW: "true" }, say: l => said.push(l), print: v => printed.push(v), wait,
    read: async signal => { signal.throwIfAborted(); return answers.shift() ?? "CANCEL"; },
    fetchImpl: (async (url: string, init: any) => {
      const op = String(url).split("/").pop()!;
      calls.push({ op, body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers });
      server.onCall(op);
      if (server.down) throw new Error("offline");
      init?.signal?.throwIfAborted();
      return replies[op](calls.at(-1)!.body);
    }) as typeof fetch,
  });
  return { run, server, calls, said, printed, wait, store, revision, approvalId, file, work, ops: () => calls.map(c => c.op) };
}

it("asks for the password, links the phone, sends the draft and shows the signed answer", async () => {
  const f = fixture();
  f.wait.mockImplementation(async () => { if (f.wait.mock.calls.length === 3) f.server.decision = "APPROVED"; });
  expect(await f.run()).toBe(0);
  expect(f.ops()).toEqual(["pipe-1", "pairing-session", "issue", "review", "decide", "status", "publish", "outcome", "outcome", "outcome"]);
  const sent = f.calls.find(c => c.op === "publish")!;
  expect(sent.body).toEqual({ pipelineId: "pipe-1", replaces: null, draft: { kind: "PLAN", sessionId: "feature", revision: f.revision, digest, text } });
  expect(sent.headers["X-Braavo-Pairing-Handle"]).toBe(handle);
  expect(f.printed).toEqual([{ state: "decided", kind: "PLAN", revision: f.revision, digest, approvalId: f.approvalId, decision: "APPROVED",
    receiptRef: "ab".repeat(16), decidedAtMs: expect.any(Number), authorized: false }]);
  expect(JSON.stringify([f.printed, f.said])).not.toContain("Sign ğ");
  expect(f.said.at(-1)).toBe("Approved on the phone. Nothing was started.");
  expect(f.store.read().phase).toBe("ready");
});

it("reports a rejection with a failure code", async () => {
  const f = fixture();
  f.server.decision = "REJECTED";
  expect(await f.run()).toBe(1);
  expect(f.printed[0]).toMatchObject({ state: "decided", decision: "REJECTED" });
});

it("withdraws a draft nobody decided on, and an interrupt does the same", async () => {
  for (const how of ["time", "interrupt"]) {
    const f = fixture();
    const start = Date.now();
    f.wait.mockImplementation(async () => {
      if (how === "interrupt") process.emit("SIGINT", "SIGINT");
      else vi.spyOn(Date, "now").mockReturnValue(start + 235_000);
    });
    const keep = () => {};
    process.on("SIGINT", keep);
    try { expect(await f.run()).toBe(how === "interrupt" ? 130 : 1); } finally { process.off("SIGINT", keep); }
    vi.restoreAllMocks();
    expect(f.calls.find(c => c.op === "abort")!.body).toEqual({ revision: f.revision, approvalId: f.approvalId });
    expect(f.printed[0]).toMatchObject({ state: "withdrawn", authorized: false });
    expect(f.store.read().phase).toBe("cancelled");
  }
});

it("tells the truth when the signature arrived before the withdrawal", async () => {
  const f = fixture();
  const start = Date.now();
  f.wait.mockImplementation(async () => { vi.spyOn(Date, "now").mockReturnValue(start + 235_000); });
  f.server.onAbort = () => { f.server.decision = "APPROVED"; };
  expect(await f.run()).toBe(0);
  expect(f.printed[0]).toMatchObject({ state: "decided", decision: "APPROVED" });
});

it("says unsent only when the draft was refused or withdrawn, and unknown when it may still arrive", async () => {
  for (const [stored, status, state] of [[true, 502, "unsent"], [false, 502, "unknown"], [false, 403, "unsent"]] as const) {
    const f = fixture();
    f.server.publish = () => { if (stored) f.server.published = f.revision; return new Response("gateway", { status }); };
    expect(await f.run()).toBe(1);
    expect(f.calls.at(-1)!.op).toBe(status === 502 ? "abort" : "publish");
    expect(f.printed[0]).toMatchObject({ state });
    expect(f.printed[0]).not.toHaveProperty("approvalId");
    if (state === "unknown") expect(f.said.at(-1)).toContain("not known whether the draft arrived");
  }
});

it("a lost connection leaves the command that reads the signed answer later, although the local draft is gone", async () => {
  const f = fixture(["first", ...pairing, "again"]);
  const start = Date.now();
  f.wait.mockImplementation(async () => { f.server.down = true; f.server.decision = "APPROVED"; vi.spyOn(Date, "now").mockReturnValue(start + 235_000); });
  expect(await f.run()).toBe(1);
  expect(f.printed[0]).toMatchObject({ state: "unknown", approvalId: f.approvalId });
  expect(f.store.read()).toMatchObject({ phase: "cancelled", digest: null });
  vi.restoreAllMocks();
  f.server.down = false;
  const command = f.said.find(l => l.startsWith("braavo code --draft-outcome "))!;
  expect(await f.run(command.split(" ").slice(2))).toBe(0);
  expect(f.printed[1]).toMatchObject({ state: "decided", decision: "APPROVED" });
});

it("never takes the outcome of another revision for its own", async () => {
  const f = fixture();
  const start = Date.now();
  f.server.decision = "APPROVED";
  f.server.revision = randomUUID();
  f.wait.mockImplementation(async () => { vi.spyOn(Date, "now").mockReturnValue(start + 235_000); });
  expect(await f.run()).toBe(1);
  expect(f.printed[0]).toMatchObject({ state: "unknown" });
});

it("an interrupt before the draft leaves sends nothing", async () => {
  const keep = () => {};
  process.on("SIGINT", keep);
  try {
    for (const at of ["pipe-1", "pairing-session", "status"]) {
      const f = fixture();
      f.server.onCall = op => { if (op === at) process.emit("SIGINT", "SIGINT"); };
      expect(await f.run()).toBe(130);
      expect(f.ops().at(-1)).toBe(at);
      expect(f.printed).toEqual([]);
      expect(f.store.read().phase).toBe("ready");
    }
  } finally { process.off("SIGINT", keep); }
});

it("lets a plan speak of passwords and tokens, and stops a value that looks real", () => {
  for (const plain of ["Access token: refreshed every hour", "Reset password: implement the form", "const token = getToken()", "- Tokens:\n\nImplement rotation in 2026-12",
    "password = process.env.DB_PASSWORD"]) expect(draftHoldsSecret(plain)).toBe(false);
  const value = randomUUID().replaceAll("-", "") + "a1";
  for (const real of ["DB_PASSWORD=" + value, "api_key: \"" + value + "\"", "postgres://user:" + value + "@db/x"]) expect(draftHoldsSecret(real)).toBe(true);
});

it("refuses a text with a key, with turned writing, and a file that is no file, before the password", async () => {
  for (const [body, line] of [["Use AKIA" + "ABCDEFGH12345678 for it", "password or key"], ["turn \u202e it", "direction signs"]]) {
    const f = fixture(undefined, body);
    expect(await f.run()).toBe(1);
    expect(f.said.at(-1)).toContain(line);
    expect(f.calls).toEqual([]);
  }
  const f = fixture();
  expect(await f.run(["--draft-review", "feature", f.work, "PLAN", f.revision, "pipe-1", "/dev/null"])).toBe(1);
  expect(f.calls).toEqual([]);
});

it("asks for no password when the text, the workflow or the arguments do not fit", async () => {
  const f = fixture();
  writeFileSync(f.file, text + "changed");
  expect(await f.run()).toBe(1);
  writeFileSync(f.file, text);
  f.server.workflow = 404;
  expect(await f.run()).toBe(1);
  expect(f.ops()).toEqual(["pipe-1"]);
  const args = ["--draft-review", "feature", f.work, "PLAN", f.revision, "pipe-1", f.file];
  const put = (at: number, value: string) => args.map((a, i) => i === at ? value : a);
  for (const bad of [args.slice(0, 6), [...args, "x"], put(3, "NOTE"), put(4, "r"), put(5, "../x"), put(6, "--yes")])
    expect(await f.run(bad)).toBeUndefined();
  expect(f.calls).toHaveLength(1);
  expect(f.store.read().phase).toBe("ready");
});

it("sends nothing without an approved phone", async () => {
  const f = fixture(["first", "PAIR", "REVIEW", fingerprint, "CANCEL"]);
  expect(await f.run()).toBe(1);
  expect(f.ops()).not.toContain("publish");
  expect(f.printed).toEqual([]);
  expect(f.store.read().phase).toBe("ready");
});

it("reads the answer after a new sign-in by naming the draft, without the phone", async () => {
  const f = fixture(["first"]);
  f.server.decision = "APPROVED";
  const args = ["--draft-outcome", "feature", f.revision, f.approvalId, digest];
  expect(await f.run(args)).toBe(0);
  expect(f.ops()).toEqual(["pairing-session", "outcome"]);
  expect(f.calls[1].body).toEqual({ approvalId: f.approvalId, draft: { revision: f.revision, digest, sessionId: "feature" } });
  expect(f.printed[0]).toMatchObject({ state: "decided", decision: "APPROVED", authorized: false });
  for (const bad of [args.slice(0, 4), [...args, "x"], [...args.slice(0, 4), "ab"]]) expect(await f.run(bad)).toBeUndefined();
  expect(f.calls).toHaveLength(2);
});

it("has every text in 14 languages", () => {
  for (const row of draftReviewRows) {
    expect(row).toHaveLength(14);
    expect(new Set(row).size).toBe(14);
    for (const cell of row) expect(cell.includes("{0}")).toBe(row[0].includes("{0}"));
  }
});
