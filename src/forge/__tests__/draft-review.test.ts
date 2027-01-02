import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftRemarks } from "../../daemon/draft-remark";
import { draftState } from "../../daemon/draft-state";
import { apiFetch } from "../client";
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
const stores: { close(): void }[] = [];
beforeEach(() => { dirs = ["cfg", "work", "file"].map(n => mkdtempSync(join(tmpdir(), "kod07-" + n + "-"))); });
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

type Answer = string | (() => string);
type Review = { approvalId: string; revision: string; decision?: "APPROVED" | "REJECTED" | "INVALIDATED"; at?: number };
function fixture(answers: Answer[] = ["first", ...pairing], body = text) {
  const [config, work, files] = dirs;
  const file = join(files, "plan.txt");
  writeFileSync(file, body);
  const store = draftState(config, work, "feature");
  stores.push(store); // Windows removes no folder with an open database in it
  const revision = store.begin("PLAN");
  store.finish("PLAN", revision, body);
  const approvalId = randomUUID();
  const now = Date.now();
  const row = { deviceId: "phone3", keyId: "key3", fingerprint, intentId: "45".repeat(32), expiresAtMs: now + 120_000 };
  const reviews: Review[] = [];
  let exhausted = false;
  const server = { published: undefined as undefined | string, decision: undefined as undefined | "APPROVED" | "REJECTED" | "INVALIDATED",
    publish: undefined as undefined | (() => Response), workflow: 200, onAbort: () => {}, onCall: (_op: string) => {}, down: false, revision,
    /** A rejection with words, as the platform answers it: the text once, its digest always. */
    words: undefined as undefined | string | null, signed: undefined as undefined | string };
  const env: Record<string, string> = { BRAAVO_ARTIFACT_REVIEW: "true" };
  const calls: { op: string; body: any; headers: any }[] = [];
  const denied = () => Response.json({ error: "denied" }, { status: 403 });
  const replies: Record<string, (body: any) => Response> = {
    "pairing-session": () => Response.json({ handle }, { status: 201 }),
    issue: () => { row.expiresAtMs = Date.now() + 120_000; return Response.json({ qrText, link: "braavolabs://pair/v1#" + "ab".repeat(32), expiresAtMs: row.expiresAtMs }); },
    review: () => Response.json(row),
    decide: () => Response.json({ decision: "APPROVE", validUntil: Date.now() + 50_000 }),
    status: () => Response.json({ ...row, expiresAtMs: row.expiresAtMs + 130_000 }),
    "pipe-1": () => Response.json({ id: "pipe-1" }, { status: server.workflow }),
    publish: body => { if (server.publish) return server.publish(); server.published = body.draft.revision;
      reviews.push({ approvalId: reviews.length ? randomUUID() : approvalId, revision: body.draft.revision }); return Response.json({ approvalId: reviews.at(-1)!.approvalId }); },
    outcome: body => {
      const review = reviews.find(r => r.approvalId === body.approvalId);
      const decision = review?.decision ?? (review === reviews.at(-1) ? server.decision : undefined);
      const base = { version: "artifact-review.v1", approvalId: body.approvalId, revision: server.revision !== revision ? server.revision : review?.revision ?? revision, executes: false, decision };
      if (decision === "REJECTED" && server.words !== undefined && body.version === "artifact-review.v2") {
        const words = server.words;
        server.signed ??= createHash("sha256").update(words ?? "").digest("hex");
        server.words = null;
        return Response.json({ ...base, version: "artifact-review.v2", committed: true, receiptRef: "ab".repeat(16), decidedAtMs: review?.at ?? now, words, wordsDigest: server.signed });
      }
      return !decision ? denied() : Response.json(decision === "INVALIDATED" ? { ...base, committed: false }
        : { ...base, committed: true, receiptRef: "ab".repeat(16), decidedAtMs: review?.at ?? now });
    },
    abort: body => {
      server.onAbort();
      // As on the platform: what was signed is not withdrawn, so `aborted` always means that nobody signed.
      const review = reviews.find(r => r.revision === body.revision);
      const decision = review?.decision ?? (review === reviews.at(-1) ? server.decision : undefined);
      if ((!review && body.revision !== server.published) || (decision && decision !== "INVALIDATED")) return denied();
      if (review) review.decision = "INVALIDATED";
      return Response.json({ aborted: true });
    },
  };
  const said: string[] = [], printed: any[] = [];
  const wait = vi.fn(async (_ms: number, _signal: AbortSignal) => {});
  const screens: string[] = [];
  const run = (argv = ["--draft-review", "feature", work, "PLAN", revision, "pipe-1", file]) => draftReviewCommand(argv, {
    cfg: { apiUrl: api, token: "test" } as never, config, env, say: l => said.push(l), print: v => printed.push(v), wait, gone: () => exhausted,
    read: async (signal, screen) => {
      signal.throwIfAborted();
      screens.push(screen);
      const next = answers.shift();
      exhausted = next === undefined;
      return typeof next === "function" ? next() : next ?? "CANCEL";
    },
    fetchImpl: (async (url: string, init: any) => {
      const op = String(url).split("/").pop()!;
      calls.push({ op, body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers });
      server.onCall(op);
      if (server.down) throw new Error("offline");
      init?.signal?.throwIfAborted();
      return replies[op](calls.at(-1)!.body);
    }) as typeof fetch,
  });
  return { run, env, config, server, calls, said, printed, wait, store, revision, approvalId, file, work, reviews, screens, ops: () => calls.map(c => c.op),
    published: () => calls.filter(c => c.op === "publish").map(c => c.body.draft) };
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

it("withdraws a draft nobody decided on when the terminal is gone, and an interrupt does the same", async () => {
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

/** The clock moves only while the command waits. */
function clock(f: ReturnType<typeof fixture>, each: (ms: number, now: number) => void = () => {}) {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  f.wait.mockImplementation(async ms => { now += ms; each(ms, now); });
}

it("nobody answered: the same draft is published again after a new sign-in, once per sign-in, and the answer to it counts", async () => {
  const f = fixture(["first", ...pairing, "second", ...pairing, "third", ...pairing]);
  clock(f, () => { if (f.reviews.length === 3) f.server.decision = "APPROVED"; });
  expect(await f.run()).toBe(0);
  const drafts = f.published();
  expect(drafts).toHaveLength(3);
  expect(drafts[0].revision).toBe(f.revision);
  expect(new Set(drafts.map(d => d.revision)).size).toBe(3);
  for (const d of drafts) expect(d).toEqual({ kind: "PLAN", sessionId: "feature", revision: d.revision, digest, text });
  expect(f.calls.filter(c => c.op === "publish").every(c => c.body.replaces === null)).toBe(true);
  expect(f.ops().filter(op => op === "publish" || op === "abort")).toEqual(["publish", "abort", "publish", "abort", "publish"]);
  expect(f.printed).toEqual([expect.objectContaining({ state: "decided", decision: "APPROVED", revision: f.revision, publishedRevision: drafts[2].revision, approvalId: f.reviews[2].approvalId })]);
  expect(f.store.read().phase).toBe("ready");
  expect(f.said).toContain("This question is there as long as Braavo is open on your computer.");
  expect(f.screens.filter(s => s.startsWith("Nobody has answered yet."))).toHaveLength(2);
  expect(f.said.filter(l => l.startsWith("braavo code --draft-outcome ")).map(l => l.split(" ")[4])).toEqual(drafts.map(d => d.revision));
});

it("an interrupt while it asks for the next sign-in withdraws the question", async () => {
  const keep = () => {};
  process.on("SIGINT", keep);
  try {
    const f = fixture(["first", ...pairing, () => { process.emit("SIGINT", "SIGINT"); return ""; }]);
    clock(f);
    expect(await f.run()).toBe(130);
    expect(f.published()).toHaveLength(1);
    expect(f.printed).toEqual([expect.objectContaining({ state: "withdrawn", authorized: false })]);
    expect(f.store.read().phase).toBe("cancelled");
  } finally { process.off("SIGINT", keep); }
});

it("an answer that arrived while the connection was lost is read after the next sign-in, and nothing is published again", async () => {
  const f = fixture(["first", ...pairing, () => { f.server.down = false; return "second"; }, ...pairing]);
  clock(f, () => { f.server.down = true; f.reviews[0].decision = "REJECTED"; });
  expect(await f.run()).toBe(1);
  expect(f.published()).toHaveLength(1);
  expect(f.printed).toEqual([expect.objectContaining({ state: "decided", decision: "REJECTED", approvalId: f.approvalId })]);
  expect(f.calls.at(-1)!.body).toEqual({ approvalId: f.approvalId, draft: { revision: f.revision, digest, sessionId: "feature" } });
});

it("never two at a time: a draft that could not be withdrawn is published again only when nobody can sign it any more; the first answer counts once", async () => {
  const f = fixture(["first", ...pairing, () => { f.server.down = false; return "second"; }, ...pairing]);
  const first = Date.now();
  let again = 0;
  clock(f, (_ms, now) => {
    if (f.reviews.length === 1 && again === 0 && now > first + 60_000 && f.published().length === 1 && !f.server.down && f.ops().filter(o => o === "pairing-session").length === 1) f.server.down = true;
    if (f.reviews.length === 2 && !again) { again = now; f.reviews[0].decision = "REJECTED"; f.reviews[0].at = first + 50_000; }
  });
  expect(await f.run()).toBe(1);
  expect(f.published()).toHaveLength(2);
  expect(again).toBeGreaterThan(first + 300_000);
  expect(f.printed).toEqual([expect.objectContaining({ state: "decided", decision: "REJECTED", approvalId: f.approvalId })]);
  expect(f.reviews[1].decision).toBe("INVALIDATED");
});

it("a failed reading of an earlier publishing is repeated, and nothing is published in between", async () => {
  let faults = 0, back = false;
  const f = fixture(["first", ...pairing, () => { f.server.down = false; back = true; faults = 2; return "second"; }, ...pairing]);
  clock(f, () => { if (!back) { f.server.down = true; f.reviews[0].decision = "APPROVED"; } });
  f.server.onCall = op => { if (op === "outcome" && faults) { faults--; throw new Error("fault"); } };
  expect(await f.run()).toBe(0);
  expect(faults).toBe(0);
  expect(f.published()).toHaveLength(1);
});

it("a sign-in the platform does not take any more stores nothing: the same draft goes with the next one", async () => {
  const f = fixture(["first", ...pairing, "second", ...pairing]);
  f.server.publish = () => { f.server.publish = undefined; return Response.json({ error: "Unauthorized" }, { status: 401 }); };
  clock(f, () => { f.server.decision = "APPROVED"; });
  expect(await f.run()).toBe(0);
  expect(f.published().map(d => d.revision)).toEqual([f.revision, f.revision]);
  expect(f.reviews).toHaveLength(1);
});

it("renews a sign-in that would end during the session, and only then", async () => {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signed = (ms: number) => [part({}), part({ exp: Math.floor((Date.now() + ms) / 1_000) }), "x"].join(".");
  for (const [ms, renewed] of [[60_000, true], [3_600_000, false]] as const) {
    const fresh = signed(3_600_000 + 60_000), old = signed(ms), seen: string[] = [];
    await apiFetch("/pipelines/pipe-1", { cfg: { apiUrl: api, token: old, refreshToken: randomUUID() } as never, raw: true, validForMs: 600_000, save: () => {},
      fetchImpl: (async (url: string, init: any) => {
        seen.push(String(url).split("/").pop()!);
        if (seen.at(-1) === "refresh") return Response.json({ token: fresh });
        expect(init.headers.Authorization).toBe("Bearer " + (renewed ? fresh : old));
        return Response.json({ id: "pipe-1" });
      }) as never });
    expect(seen).toEqual(renewed ? ["refresh", "pipe-1"] : ["pipe-1"]);
  }
});

it("a closed window withdraws the draft", async () => {
  const f = fixture(), keep = () => {};
  process.on("SIGHUP", keep);
  try {
    f.wait.mockImplementation(async () => { process.emit("SIGHUP", "SIGHUP"); });
    expect(await f.run()).toBe(130);
  } finally { process.off("SIGHUP", keep); }
  expect(f.reviews[0].decision).toBe("INVALIDATED");
  expect(f.printed[0]).toMatchObject({ state: "withdrawn" });
});

it("a refused publishing is tried again with a growing pause and never without end", async () => {
  const f = fixture(["first", ...pairing, "second", ...pairing]);
  const pauses: number[] = [];
  clock(f, ms => { if (f.reviews.length) f.server.publish = () => Response.json({ error: "denied" }, { status: 403 }); if (ms !== 3_000) pauses.push(ms); });
  expect(await f.run()).toBe(1);
  expect(pauses.slice(0, 5)).toEqual([10_000, 20_000, 40_000, 80_000, 160_000]);
  expect(f.published()).toHaveLength(6);
  expect(new Set(f.published().map(d => d.revision)).size).toBe(6);
  expect(f.said).toContain("The draft was not taken this time. It is sent again in 10 seconds.");
  expect(f.printed[0]).toMatchObject({ state: "withdrawn" });
});

it("a sign-in that fails keeps the question open, says so and publishes nothing", async () => {
  const f = fixture(["first", ...pairing, "", "wrong", "PAIR", "REVIEW", fingerprint, "CANCEL", "right", ...pairing]);
  clock(f, () => { if (f.reviews.length === 2) f.server.decision = "APPROVED"; });
  expect(await f.run()).toBe(0);
  expect(f.published()).toHaveLength(2);
  expect(f.said.filter(l => l === "The sign-in did not work. The question is still open.")).toHaveLength(2);
});

it("a draft that was replaced on the computer is not published again", async () => {
  const f = fixture(["first", ...pairing, () => { f.store.begin("PLAN"); return "second"; }, ...pairing]);
  clock(f);
  expect(await f.run()).toBe(1);
  expect(f.published()).toHaveLength(1);
  expect(f.printed[0]).toMatchObject({ state: "withdrawn" });
  expect(f.store.read().phase).not.toBe("cancelled");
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

it("also stops a short value and one without a digit, and lets a plan describe them", () => {
  for (const held of ["password: hunter2", "Password: correcthorse", "DB_PASSWORD=swordfish user=app", "password: \"swordfish\", user: \"app\"", "Şimdilik password: Kestane!", "- token = `kestane` for now",
    "secret: p@ssword now", "passwd: 1234", "password: kedi", "password=ab12",
    "export DB_PASSWORD=hunter2", "export DB_PASSWORD=swordfish", "password: hunter2 (staging)", "password: hunter2;", "**Password:** hunter2", "**password**: hunter2", "- **Password**: **kestane**", "password_staging: hunter2",
    "DB_PASSWORD_PROD=kestane", "passwordStaging: kestane", "password: kestane, user: app", "password: kestane # staging", "password: kestane (staging)", "password: kestane // test", "one\r\npassword: kestane.\r\ntwo", "password: optional, then password: kestane"]) expect(draftHoldsSecret(held), held).toBe(true);
  for (const plain of ["Password: required", "Token: opaque.", "password: string;", "Reset password: ask for the old one first", "token = nextToken", "password: db.password", "return password: hashed(input)",
    "Token: 256-bit", "secret: ${DB_SECRET}", "password: <your-password>", "password: ********", "max_tokens: 100000", "Token: 86400", "let token = session;", "API key: from the vault", "PASSWORD_MIN_LENGTH=12",
    "Secret: rotated every month", "Password: none", "Password: min 8 characters", "token: v2.1", "export const token = session2", "if (password === typed1) return", "password_hash: bcrypt12", "PASSWORD_POLICY=strict", "TOKEN_TTL=900000", "token_type: bearer", "tokenizer: standard", "passwordless: enabled9",
    "**Password:** required", "**Token**: opaque", "password: hashed(input)", "Password: optional, user: required", "Password: ask, then store", "password:"]) expect(draftHoldsSecret(plain), plain).toBe(false);
  const start = performance.now();
  // The value alone in its line, whatever it begins with or holds.
  for (const held of ["password: 1234abcd", "password: 2024kedi", "password: 9lives", "password: 256kedi", "password: 12monkeys", "password: 1234", "secret: 1234567",
    "password = kestane;", "password: kestane;", "password: Admin.Pass", "password: letme/in", "password: kes-tane", "password: kes|tane", "password: Kes,tane", "password: $ecret99",
    "ADMIN_PASSWORD2=swordfish", "PASSWORD_ADMIN=swordfish", "DB_PASSWORD_STAGE=swordfish", "passwordAdmin: kestane", "password := kestane", "'password' => 'kestane'",
    "`password`: kestane", "Password (staging): kestane", "(password: kestane)", "{ password: kestane }", "| password: kestane |", "password: kestane - staging", "password: \u201ckestane\u201d",
    "{password:kestane,user:app}", "password: required, password_admin: kestane", "Return the password: hunter2",
    'const password: string = "hunter2"', 'const password: string = "hunter2abc99";', 'password: str = "kestane"', "let password: string | null = 'kestane'", 'password?: string = "kestane"', 'var password string = "kestane"', 'db_password: Optional[str] = "kestane"',
    'if (password === "hunter2")', 'password == "hunter2"', "if (password !== 'kestane') return", "password: kestane /* staging */", "password: kestane <!-- staging -->", "if (locked) use password: hunter2", "password: kestane user=\"app\"",
    'password: "my cat Kestane"', 'password: "a horse 1234"', 'DB_PASSWORD="is it 1234"', 'password: "required 1234"', "password: 'kestane badem'", "password: kestane;user: app", 'password: "kestane']) expect(draftHoldsSecret(held), held).toBe(true);
  for (const plain of ["password: 8-64 characters", "Password: 12+ characters", "Password: >=12 characters", "Password: 128-bit", "Token: 15min", "Token: 3600s", "token: 24h", "secret: 32 bytes", "Token: 100%",
    "password: string|null", "Password: required/optional", "password: string | null;", "Token: hash-encoded", "password: required+hashed", "token: HS256", "password: bcrypt(12)",
    "password: config.auth.token", "password: req.body.pass", "password: env.DB2", "password: process.env[\"DB\"]", "password: user?.password", "Token: docs/auth.md", "Password: /reset-form", "secret: ./keys/readme",
    "password: $DB_PASSWORD", "password: $dbPass", "password: {{value}}", "password: %DB_PASS%", "password: [redacted]", "PASSWORD_MAX_AGE=9000", "passwordMinLength: twelve1", "tokenType: opaque1",
    "return { token: session2 }", "(password: required)", "login(email: string, password: string)", "Password: ask the owner of the server", "password: hashPassword(input)",
    'const password: string = ""', "password: string = undefined", 'if (password === "")', 'typeof password === "string"', "if (password === typed1) {", "} else if (token !== session2) {", 'token_type === "bearer1"', "password !== null",
    "password: read-only", "Password: one-time", "Token: access", "Token: short-lived", "Token: refresh, single-use", 'password: "8-64 characters"', "secret: AES-256", "Token: integer", "password: bytes", "token: ISO-8601", "API_KEY=your-key-here", 'password="{{ password }}"', 'token: "required string"']) expect(draftHoldsSecret(plain), plain).toBe(false);
  // In quotes: places for a value, alone or with describing words, signs and paths, pass; a real value beside or behind a `{` does not.
  const places = ["{token}", "{ token }", "{{token}}", "${TOKEN}", "<token>", "$TOKEN", "***", "[redacted]", "%TOKEN%"];
  for (const place of places) for (const [open, close] of [["", ""], ['"', '"'], ["'", "'"], ["`", "`"], ['"Bearer ', '"']]) {
    const line = "api_key: " + open + place + close;
    expect(draftHoldsSecret(line), line).toBe(false);
  }
  for (const plain of ['Token: "Bearer {token}"', 'api_key: "Bearer {api_key}"', "token = `Bearer {access_token}`", 'password: "required {name}"', 'password: "{name} {surname}"',
    'password: "{user}@{host}"', 'password: "{user}:{pass}"', 'secret: "{env}/db-password"', 'token: "{{ a }} {{ b }}"', 'password: "{env:DB_PASSWORD}"', 'password: "{{ .Values.password }}"',
    'password: "{{ lookup(env) }}"', 'token: "{a}-<b>"', 'token: "{a}/$B"', 'token: "{a}:required"', 'token: "{a}@/var/run"', 'token: "<b>-{a}"', "password: {name}", "password: {value"]) expect(draftHoldsSecret(plain), plain).toBe(false);
  for (const held of ['password: "{my cat Kestane"', "password: '{hunter2'", 'DB_PASSWORD="{is it 1234"', 'password: "{kestane badem}"', 'secret: "{open sesame"', "const password = `{kestane`",
    'password: "{{my} cat Kestane"', 'password: "{name} Kestane"', 'password: "{name}hunter2"', 'api_key: "Bearer {token} hunter2abc"', 'password: "{name}-hunter2"', 'password: "{name}@kestane"', 'password: "hunter2-{name}"']) expect(draftHoldsSecret(held), held).toBe(true);
  // A place written as code (a lookup, a call, `?.`, a `!r`) is a place too; the same shape around anything else is not.
  for (const plain of [`password: "{config['token']}"`, `password: '{config["token"]}'`, `token: "{config['db.pass-word']}"`, 'token: "{getToken()}"', 'api_key: "Bearer {client.getToken()}"',
    'token: "{user?.token}"', 'token: "{ user?.auth?.getToken() }"', 'password: "{token!r}"', 'password: "{env}/{config[\'name\']}"']) expect(draftHoldsSecret(plain), plain).toBe(false);
  for (const held of [`password: "{config['Kestane 12']}"`, `password: "{config['hunter2']}"`, 'password: "{hunter2()}"', 'password: "{Kestane(1234)}"', 'password: "{kestane?.2024}"', 'password: "{hunter2!r}"',
    'password: "{kestane!x}"', 'password: "{kestane[0]}"', 'password: "{getToken()}hunter2"', `password: "{config['token']} kestane"`, 'password: "{kestane[badem]}"']) expect(draftHoldsSecret(held), held).toBe(true);
  // A braced word may carry a template sign in front (`$`, `$$`, `#`, `%`) and one sentence mark behind; `/` begins a path.
  for (const name of ["password", "token", "api_key"]) {
    for (const value of ["#{password}", "#{user.password}", "#{token}", "%{token}", "%{api_key}", "$${DB_PASSWORD}", "Bearer $${TOKEN}", "${TOKEN}", "{token}?", "{password}!",
      "{token}.", "{token},", "{token};", "{token}...", "Token: {token}?", "{name}: {token}", "{token}: expired", "#{token}?", "{user}_{host}", "{a}/"]) {
      const line = name + ': "' + value + '"';
      expect(draftHoldsSecret(line), line).toBe(false);
    }
    // Any other sign stuck to the outer end is part of a value.
    for (const value of ["_{kestane}", "{kestane}_", "-{kestane}", "Bearer -{kestane}", "@{kestane}", "={kestane}", "!{kestane}", "_${kestane}", "##{kestane}", "#{kestane}#",
      "{kestane}!!", "{kestane}?!", "{kestane}#", "{kestane}__________", "{a}{kestane}-"]) {
      const line = name + ': "' + value + '"';
      expect(draftHoldsSecret(line), line).toBe(true);
    }
  }
  // Bold, `@` or `=` in front and `%` behind: a place only around a word that itself names a secret.
  const dress = [["**", "**"], ["@", ""], ["=", ""], ["=$", ""], ["", "%"]];
  for (const name of ["password", "token", "api_key"]) {
    for (const [front, back] of dress) {
      for (const value of ["{password}", "{token}", "{ api_key }", "{DB_PASSWORD}", "{userToken}", "{user.password}", "{{client_secret}}"]) {
        for (const [before, after] of [["", ""], ["Bearer ", ""], ["", "."], ["", " {name}"]]) {
          const line = name + ': "' + before + front + value + back + after + '"';
          expect(draftHoldsSecret(line), line).toBe(false);
        }
      }
      for (const value of ["{kestane}", "{ kestane }", "{token.kestane}", "{monkey}", "{config['token']}", "{getToken()}"]) {
        const line = name + ': "' + front + value + back + '"';
        expect(draftHoldsSecret(line), line).toBe(true);
      }
      for (const value of [front + "{token}" + back + "kestane", "kestane" + front + "{token}" + back, front + "{token}" + back + " kestane"]) {
        const line = name + ': "' + value + '"';
        expect(draftHoldsSecret(line), line).toBe(true);
      }
    }
    for (const value of ["*{token}*", "**{token}", "{token}**", "***{token}***", "**{token}%", "@{token}%", "={token}**", "@@{token}", "=={token}", "{token}%%", "%{token}%x",
      "_{token}", "{token}_", "-{token}", "!{token}", "##{token}", "{token}#", "{token}!!", "{a}@{token}-"]) {
      const line = name + ': "' + value + '"';
      expect(draftHoldsSecret(line), line).toBe(true);
    }
  }
  for (const long of ["password: \"" + "{a}".repeat(10_000) + " x\"", "password: ".repeat(3_200), "password" + " ".repeat(32_000), "password:" + ".".repeat(32_000), "password:" + "a/".repeat(16_000), "password:" + "a,".repeat(16_000), "password:" + "a.".repeat(16_000), "password: " + "a_".repeat(16_000), "password(".repeat(3_500), "password: a|".repeat(2_600), "password: " + "a|".repeat(16_000), "password: " + "a | ".repeat(8_000), "password" + "?".repeat(32_000), "password: \"a".repeat(2_600), "password: " + "a;".repeat(16_000)]) draftHoldsSecret(long);
  expect(performance.now() - start).toBeLessThan(2_000);
});

it("answers in time on a long code place and a long run of signs", () => {
  const start = performance.now();
  for (const long of ["password: \"{a" + ".a".repeat(16_000) + "\"", "password: \"{a" + "()".repeat(16_000) + "\"", "password: \"" + "_".repeat(32_000) + "{\"", "password: \"{a}" + "!".repeat(32_000) + "x\""]) draftHoldsSecret(long);
  expect(performance.now() - start).toBeLessThan(2_000);
});

it("refuses a text with a key, with turned writing, and a file that is no file, before the password", async () => {
  for (const [body, line] of [["Use AKIA" + "ABCDEFGH12345678 for it", "password or key"], ["Sign in with password: kestane", "password or key"], ["turn \u202e it", "direction signs"]]) {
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

const words = "Önce testler.\n  | Approved on the phone.";
/** The fixture with the switch for words on. */
function spoken(answers?: Answer[]) {
  const f = fixture(answers);
  f.env.BRAAVO_ARTIFACT_REVIEW_WORDS = "true";
  f.server.decision = "REJECTED";
  f.server.words = words;
  return f;
}
/** Looks into the record as the next draft does. */
function waiting(f: ReturnType<typeof fixture>, name = "feature", kind: "PLAN" | "SPEC" = "PLAN") {
  const remarks = draftRemarks(f.config);
  try { return remarks.waiting(f.work, name, kind); } finally { remarks.close(); }
}

it("words with a rejection are shown as the person's own and wait for the agent with the draft they are about", async () => {
  const f = spoken();
  expect(await f.run()).toBe(1);
  expect(f.calls.find(c => c.op === "publish")!.body.version).toBe("artifact-review.v2");
  expect(f.calls.find(c => c.op === "outcome")!.body.version).toBe("artifact-review.v2");
  expect(f.printed).toEqual([expect.objectContaining({ state: "decided", decision: "REJECTED", words: "kept", authorized: false })]);
  expect(JSON.stringify(f.printed)).not.toContain("testler");
  expect(f.said.slice(-3)).toEqual(["Rejected on the phone. Nothing was started.",
    "Your words with the rejection:\n  | Önce testler.\n  |   | Approved on the phone.",
    "They wait on this computer. The agent gets them with the next draft of the same name and folder."]);
  expect(waiting(f)).toEqual({ kind: "PLAN", text, words, answeredAt: expect.any(Number) });
  expect(waiting(f, "other")).toBeUndefined();
  expect(waiting(f, "feature", "SPEC")).toBeUndefined();
});

it("with the switch for words off nothing is asked, kept or said, and no record is made", async () => {
  for (const value of [undefined, "1"]) {
    const f = spoken();
    delete f.env.BRAAVO_ARTIFACT_REVIEW_WORDS;
    if (value) f.env.BRAAVO_ARTIFACT_REVIEW_WORDS = value;
    expect(await f.run()).toBe(1);
    expect(f.calls.every(c => !c.body || !("version" in c.body))).toBe(true);
    expect(f.printed[0]).not.toHaveProperty("words");
    expect(f.said.at(-1)).toBe("Rejected on the phone. Nothing was started.");
    expect(existsSync(join(f.config, "draft-remarks-v1.sqlite"))).toBe(false);
  }
});

it("words whose hash does not fit are neither shown nor kept", async () => {
  const f = spoken();
  f.server.signed = "0".repeat(64);
  expect(await f.run()).toBe(1);
  expect(f.printed[0]).toMatchObject({ decision: "REJECTED", words: "unproven" });
  expect(JSON.stringify([f.said, f.printed])).not.toContain("testler");
  expect(f.said.at(-1)).toBe("The words with this rejection could not be verified, so they are not shown.");
  expect(waiting(f)).toBeUndefined();
});

it("says that there were words when the platform has erased them, and leaves no draft text here", async () => {
  const f = spoken();
  f.server.words = null;
  expect(await f.run()).toBe(1);
  expect(f.printed[0]).toMatchObject({ words: "gone" });
  expect(f.said.at(-1)).toBe("There were words with this rejection, but they can no longer be read.");
  const remarks = draftRemarks(f.config);
  try { expect(remarks.keep(f.approvalId, digest, "late")).toBe(false); } finally { remarks.close(); }
});

it("an approval, a rejection without words and a withdrawal leave nothing in the record", async () => {
  for (const how of ["APPROVED", "REJECTED", "INVALIDATED"] as const) {
    const f = spoken();
    f.server.words = undefined;
    f.server.decision = how;
    clock(f);
    await f.run();
    expect(f.printed[0]).not.toHaveProperty("words");
    const remarks = draftRemarks(f.config);
    try { expect(remarks.keep(f.approvalId, digest, "late"), how).toBe(false); } finally { remarks.close(); }
  }
});

it("an answer that is read twice before it counts keeps its words", async () => {
  // The first publishing holds an answer that cannot be read at first, so the second one's answer is asked for again.
  const f = spoken(["first", ...pairing, () => { f.server.down = false; return "second"; }, ...pairing]);
  f.server.decision = undefined;
  const first = Date.now();
  let again = false, faults = 2;
  clock(f, (_ms, now) => {
    if (f.reviews.length === 1 && !again && now > first + 60_000 && f.ops().filter(o => o === "pairing-session").length === 1) f.server.down = true;
    if (f.reviews.length === 2 && !again) { again = true; f.reviews[1].decision = "REJECTED"; }
  });
  f.server.onCall = op => { if (again && op === "outcome" && f.calls.at(-1)!.body.approvalId === f.approvalId && faults) { faults--; throw new Error("fault"); } };
  expect(await f.run()).toBe(1);
  expect(faults).toBe(0);
  expect(f.calls.filter(c => c.op === "outcome" && c.body.approvalId === f.reviews[1].approvalId).length).toBeGreaterThan(1);
  expect(f.printed[0]).toMatchObject({ decision: "REJECTED", words: "kept", approvalId: f.reviews[1].approvalId });
  expect(waiting(f)).toMatchObject({ words });
});

it("words read later with --draft-outcome reach the same slot, and a second reading still shows them", async () => {
  const f = spoken(["first", ...pairing, "again", "once more"]);
  f.server.decision = undefined;
  const start = Date.now();
  f.wait.mockImplementation(async () => { f.server.down = true; f.server.decision = "REJECTED"; vi.spyOn(Date, "now").mockReturnValue(start + 235_000); });
  expect(await f.run()).toBe(1);
  expect(f.printed[0]).toMatchObject({ state: "unknown" });
  vi.restoreAllMocks();
  f.server.down = false;
  const command = f.said.find(l => l.startsWith("braavo code --draft-outcome "))!.split(" ").slice(2);
  for (const n of [1, 2]) {
    expect(await f.run(command)).toBe(1);
    expect(f.printed[n]).toMatchObject({ decision: "REJECTED", words: "kept" });
    expect(waiting(f)).toMatchObject({ text, words });
  }
});

it("a record that cannot be written does not hold the answer back: the words are shown, and the person is told to add them", async () => {
  const f = spoken();
  writeFileSync(join(f.config, "draft-remarks-v1.sqlite"), "no database", { mode: 0o600 });
  expect(await f.run()).toBe(1);
  expect(f.printed[0]).toMatchObject({ decision: "REJECTED", words: "shown" });
  expect(f.said.at(-2)).toContain("Önce testler.");
  expect(f.said.at(-1)).toBe("Your words could not be kept on this computer. Add them to the next task yourself.");
});

it.skipIf(process.platform === "win32")("a record that is refused halfway does not hold the answer back either", async () => {
  const f = spoken();
  f.server.onCall = op => { if (op === "outcome") chmodSync(join(f.config, "draft-remarks-v1.sqlite"), 0o666); };
  expect(await f.run()).toBe(1);
  expect(f.printed[0]).toMatchObject({ decision: "REJECTED", words: "shown" });
});

it("has every text in 14 languages", () => {
  for (const row of draftReviewRows) {
    expect(row).toHaveLength(14);
    expect(new Set(row).size).toBe(14);
    for (const cell of row) expect(cell.includes("{0}")).toBe(row[0].includes("{0}"));
  }
});
