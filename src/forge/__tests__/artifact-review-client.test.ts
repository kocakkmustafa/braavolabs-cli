import { createHash, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { artifactReviewEnabled, createArtifactReviewClient, reviewWordsEnabled, showableWords, type LocalDraft, type OwnerLease } from "../artifact-review-client";

const api = "https://braavolabs.com/api/v1";
const handle = "cd".repeat(32);
const on = { BRAAVO_ARTIFACT_REVIEW: "true" };
const id = randomUUID();
const revision = randomUUID();
const receiptRef = "ab".repeat(16);
const text = "1. Add the client\n2. Test it";
afterEach(() => { vi.useRealTimers(); });

function lease(over: Partial<OwnerLease> = {}, ctl = new AbortController()) {
  let live = true;
  return Object.assign({ apiUrl: api, token: "tok", expiresAtMs: Date.now() + 300_000, handle: () => handle,
    current: () => live, signal: ctl.signal, end: () => { live = false; } }, over);
}
const json = (body: unknown, status = 200, type = "application/json") =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": type } });
const base = { version: "artifact-review.v1", approvalId: id, revision, executes: false };
const committed = { ...base, decision: "APPROVED", committed: true, receiptRef, decidedAtMs: 1_700_000_000_000 };
function server(reply: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<[string, RequestInit]> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => { calls.push([url, init]); return reply(url, init); }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const local = (ok = true): LocalDraft & { cancelled: number; seen: unknown[][] } => ({ cancelled: 0, seen: [],
  match(...a: unknown[]) { this.seen.push(a); if (!ok) throw new Error("x"); return {}; }, cancel() { this.cancelled++; return true; } });

it("is off unless explicitly enabled and then makes no request", async () => {
  expect(artifactReviewEnabled({})).toBe(false);
  expect(artifactReviewEnabled({ BRAAVO_ARTIFACT_REVIEW: "1" })).toBe(false);
  const s = server(() => json(committed));
  const c = createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: {} });
  expect(await c.outcome(id)).toEqual({ state: "denied", authorizes: false });
  expect(s.calls).toHaveLength(0);
});

it("reads a committed outcome with exact headers and never authorizes execution", async () => {
  const s = server(() => json(committed));
  const out = await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).outcome(id);
  expect(out).toEqual({ state: "committed", approvalId: id, revision, decision: "APPROVED", receiptRef, decidedAtMs: 1_700_000_000_000, authorizes: false });
  const [url, init] = s.calls[0];
  expect(url).toBe(api + "/artifact-review/v1/outcome");
  expect(JSON.parse(String(init.body))).toEqual({ approvalId: id });
  expect(init.headers).toEqual({ Authorization: "Bearer tok", "Content-Type": "application/json", "X-Braavo-Pairing-Handle": handle });
  expect(init.redirect).toBe("error");
  expect(init.credentials).toBe("omit");
});

it("reads replaced or cancelled reviews as invalidated, not committed", async () => {
  const s = server(() => json({ ...base, decision: "INVALIDATED", committed: false }));
  expect(await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).outcome(id))
    .toEqual({ state: "invalidated", approvalId: id, revision, authorizes: false });
});

it("reads an expired but unclosed review (platform 403) as denied", async () => {
  const s = server(() => json({ error: "denied" }, 403));
  expect(await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).outcome(id)).toEqual({ state: "denied", authorizes: false });
});

it.each([
  ["executes true", { ...committed, executes: true }],
  ["wrong approval", { ...committed, approvalId: randomUUID() }],
  ["committed without receipt", { ...base, decision: "APPROVED", committed: true }],
  ["invalidated but committed", { ...base, decision: "INVALIDATED", committed: true }],
  ["extra field", { ...committed, text: "draft" }],
  ["bad receipt", { ...committed, receiptRef: "x" }],
  ["wrong version", { ...committed, version: "v2" }],
  ["pending decision", { ...base, decision: "PENDING", committed: false }],
])("denies a malformed outcome: %s", async (_n, body) => {
  const s = server(() => json(body));
  expect((await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).outcome(id)).state).toBe("denied");
});

it.each([["redirect-ish status", 302], ["server error", 500]])("denies on %s", async (_n, status) => {
  const s = server(() => json(committed, status));
  expect((await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).outcome(id)).state).toBe("denied");
});
it("denies a non-json, oversized or network-failed response", async () => {
  for (const reply of [() => json(committed, 200, "text/html"),
    () => new Response(JSON.stringify({ ...committed, pad: "x".repeat(5000) }), { headers: { "content-type": "application/json" } }),
    () => { throw new Error("net"); }]) {
    const s = server(reply);
    expect((await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).outcome(id)).state).toBe("denied");
  }
});

it("is bound to the live five-minute owner session: no request after it ends", async () => {
  const s = server(() => json(committed));
  const l = lease();
  const c = createArtifactReviewClient({ lease: l, fetchImpl: s.fetchImpl, env: on });
  expect((await c.outcome(id)).state).toBe("committed");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(l.expiresAtMs + 1);
  expect((await c.outcome(id)).state).toBe("denied");
  expect(s.calls).toHaveLength(1);
});

it.each(["revoked", "aborted", "no handle", "bad handle", "bad host", "http", "bad id"])("sends nothing when the lease is %s", async c => {
  const s = server(() => json(committed));
  const ctl = new AbortController();
  const l = lease({}, ctl);
  if (c === "revoked") l.end();
  if (c === "aborted") ctl.abort();
  if (c === "no handle") (l as { handle: () => string | undefined }).handle = () => undefined;
  if (c === "bad handle") (l as { handle: () => string }).handle = () => "short";
  if (c === "bad host") (l as { apiUrl: string }).apiUrl = "https://braavolabs.com.evil.test/api/v1";
  if (c === "http") (l as { apiUrl: string }).apiUrl = "http://braavolabs.com/api/v1";
  const out = await createArtifactReviewClient({ lease: l, fetchImpl: s.fetchImpl, env: on }).outcome(c === "bad id" ? "nope" : id);
  expect(out.state).toBe("denied");
  expect(s.calls).toHaveLength(0);
});

it("denies when the lease ends while the request is in flight", async () => {
  const l = lease();
  const s = server(() => { l.end(); return json(committed); });
  expect((await createArtifactReviewClient({ lease: l, fetchImpl: s.fetchImpl, env: on }).outcome(id)).state).toBe("denied");
});

const draft = { kind: "PLAN" as const, sessionId: "origin-1", revision, text };
const pipelineId = "pipe-1";
it("names the draft to a later owner session and refuses an answer about another revision", async () => {
  const proof = { revision, digest: "cd".repeat(32), sessionId: "origin-1" };
  const s = server(() => json(committed));
  const c = createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on });
  expect(await c.outcome(id, proof)).toMatchObject({ state: "committed" });
  expect(JSON.parse(String(s.calls[0][1].body))).toEqual({ approvalId: id, draft: proof });
  expect(await c.outcome(id, { ...proof, revision: randomUUID() })).toEqual({ state: "denied", authorizes: false });
});
it("publishes the complete cleared draft with its digest only when it matches the local ready draft", async () => {
  const s = server(() => json({ approvalId: id }));
  const c = createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on });
  expect(await c.publish(pipelineId, draft, local(false))).toMatchObject({ ok: false, reason: "local" });
  expect(s.calls).toHaveLength(0);
  expect(await c.publish(pipelineId, draft, local())).toEqual({ ok: true, approvalId: id, authorizes: false });
  expect(JSON.parse(String(s.calls[0][1].body))).toEqual({ pipelineId, replaces: null,
    draft: { ...draft, digest: createHash("sha256").update(text).digest("hex") } });
  expect(s.calls[0][1].headers).toMatchObject({ "X-Braavo-Pairing-Handle": handle });
});
it.each([["empty text", { text: "  " }], ["too large", { text: "x".repeat(32_769) }], ["bad revision", { revision: "r" }], ["no session", { sessionId: " " }], ["turned text", { text: "a \u202e b" }]])(
  "does not publish an invalid draft: %s", async (_n, over) => {
    const s = server(() => json({ approvalId: id }));
    const r = await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).publish(pipelineId, { ...draft, ...over }, local());
    expect(r).toMatchObject({ ok: false, reason: "local" });
    expect(s.calls).toHaveLength(0);
  });
it("a refusal is rejected; any other odd answer may have stored the draft and is unknown", async () => {
  for (const [reason, reply] of [["rejected", () => json({ error: "denied" }, 403)], ["unknown", () => json({ approvalId: "nope" })],
    ["unknown", () => json({ approvalId: id, text })], ["unknown", () => json({}, 502)], ["unknown", () => { throw new Error("timeout"); }]] as const) {
    const s = server(reply);
    expect(await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).publish(pipelineId, draft, local()))
      .toMatchObject({ ok: false, reason });
  }
});
it("abort invalidates the local draft even when the remote call fails or is unavailable", async () => {
  const l = local();
  const s = server(() => { throw new Error("net"); });
  expect(await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).abort("PLAN", revision, l, id))
    .toEqual({ localCancelled: true, remote: "failed", authorizes: false });
  expect(await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: {} }).abort("PLAN", revision, l))
    .toMatchObject({ localCancelled: true, remote: "skipped" });
  expect(l.cancelled).toBe(2);
  const ok = server(() => json({ aborted: true }));
  expect(await createArtifactReviewClient({ lease: lease(), fetchImpl: ok.fetchImpl, env: on }).abort("PLAN", revision, l, id))
    .toMatchObject({ remote: "done" });
  expect(JSON.parse(String(ok.calls[0][1].body))).toEqual({ revision, approvalId: id });
});

it("passes the exact kind, revision and text to the local match and counts characters, not bytes", async () => {
  const s = server(() => json({ approvalId: id }));
  const l = local();
  const c = createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on });
  const wide = "ş".repeat(20_000);
  expect(await c.publish(pipelineId, { ...draft, text: wide }, l)).toMatchObject({ ok: true });
  expect(l.seen[0]).toEqual(["PLAN", revision, wide]);
  expect(await c.publish(pipelineId, { ...draft, text: "x".repeat(32_768) }, l)).toMatchObject({ ok: true });
  expect(await c.publish(pipelineId, { ...draft, text: "x".repeat(32_769) }, l)).toMatchObject({ ok: false, reason: "local" });
});
it("sends exactly the five platform draft fields", async () => {
  const s = server(() => json({ approvalId: id }));
  await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on })
    .publish(pipelineId, { ...draft, extra: "x" } as typeof draft, local());
  expect(Object.keys(JSON.parse(String(s.calls[0][1].body)).draft).sort()).toEqual(["digest", "kind", "revision", "sessionId", "text"]);
});
it("abort cancels locally before any remote call", async () => {
  const l = local();
  const s = server(() => { expect(l.cancelled).toBe(1); return json({}); });
  await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).abort("PLAN", revision, l, id);
  expect(s.calls).toHaveLength(1);
});
it.each([[true, "local"], [false, "unknown"]])("an abort during a publish wins: the opened review is aborted (answered: %s) and publish is not reported as done", async (withdrawn, reason) => {
  const l = local();
  let c!: ReturnType<typeof createArtifactReviewClient>;
  const s = server(async url => {
    if (url.endsWith("/publish")) { await c.abort("PLAN", revision, { match: () => ({}), cancel: () => true }); return json({ approvalId: id }); }
    return json({ aborted: withdrawn });
  });
  c = createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on });
  expect(await c.publish(pipelineId, draft, l)).toMatchObject({ ok: false, reason });
  const last = s.calls.at(-1)!;
  expect(last[0]).toBe(api + "/artifact-review/v1/abort");
  expect(JSON.parse(String(last[1].body))).toEqual({ revision, approvalId: id });
});
it("a lease that ends during publish is unknown, not rejected", async () => {
  const l = lease();
  const s = server(() => { l.end(); return json({ approvalId: id }); });
  expect(await createArtifactReviewClient({ lease: l, fetchImpl: s.fetchImpl, env: on }).publish(pipelineId, draft, local()))
    .toMatchObject({ ok: false, reason: "unknown" });
});
it("refuses a lease with no handle for publish and a workflow name that could change the path", async () => {
  const s = server(() => json({ approvalId: id }));
  const none = lease(); (none as { handle: () => undefined }).handle = () => undefined;
  expect(await createArtifactReviewClient({ lease: none, fetchImpl: s.fetchImpl, env: on }).publish(pipelineId, draft, local()))
    .toMatchObject({ ok: false, reason: "lease" });
  for (const name of ["", "a/b", "../x", "a b"])
    expect(await createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env: on }).publish(name, draft, local())).toMatchObject({ ok: false, reason: "local" });
  expect(s.calls).toHaveLength(0);
});
it("rejects a lease that claims more than five minutes and an apiUrl with credentials or a port", async () => {
  const s = server(() => json(committed));
  for (const over of [{ expiresAtMs: Date.now() + 400_000 }, { apiUrl: "https://u:p@braavolabs.com/api/v1" }, { apiUrl: "https://braavolabs.com:444/api/v1" }]) {
    expect((await createArtifactReviewClient({ lease: lease(over), fetchImpl: s.fetchImpl, env: on }).outcome(id)).state).toBe("denied");
  }
  expect(s.calls).toHaveLength(0);
});
it("accepts a charset content type and denies a real redirect response", async () => {
  expect((await createArtifactReviewClient({ lease: lease(), env: on,
    fetchImpl: server(() => json(committed, 200, "application/json; charset=utf-8")).fetchImpl }).outcome(id)).state).toBe("committed");
  const redirected = server(() => { const r = json(committed); Object.defineProperty(r, "redirected", { value: true }); return r; });
  expect((await createArtifactReviewClient({ lease: lease(), env: on, fetchImpl: redirected.fetchImpl }).outcome(id)).state).toBe("denied");
});

// The file of the platform, copied unchanged.
const vectors = JSON.parse(readFileSync(join(__dirname, "fixtures", "artifact-review-vectors.json"), "utf8"));
const spoken = { ...on, BRAAVO_ARTIFACT_REVIEW_WORDS: "true" };
const { outcome: v2, outcomeAgain, outcomeRequest, words } = vectors.v2;
const ask = (body: unknown, env: Record<string, string> = spoken) => {
  const s = server(() => json(body));
  return createArtifactReviewClient({ lease: lease(), fetchImpl: s.fetchImpl, env }).outcome(v2.approvalId).then(out => ({ out, sent: JSON.parse(String(s.calls[0][1].body)) }));
};

it("words need both switches", () => {
  expect(reviewWordsEnabled(spoken)).toBe(true);
  for (const env of [{}, on, { BRAAVO_ARTIFACT_REVIEW_WORDS: "true" }, { ...on, BRAAVO_ARTIFACT_REVIEW_WORDS: "1" }]) expect(reviewWordsEnabled(env)).toBe(false);
});

it("reads the platform's vector of a rejection with words, and of the same answer asked again", async () => {
  const { out, sent } = await ask(v2);
  expect(sent).toEqual(outcomeRequest);
  expect(out).toMatchObject({ state: "committed", decision: "REJECTED", words: { state: "read", text: words, digest: v2.wordsDigest }, authorizes: false });
  expect((await ask(outcomeAgain)).out).toMatchObject({ decision: "REJECTED", words: { state: "gone", digest: v2.wordsDigest } });
  expect((await ask(v2, on)).out.state).toBe("denied");
});

it("allows and refuses the same words as the platform", () => {
  for (const c of vectors.wordsCases) expect(showableWords(c.words), JSON.stringify(c.words.slice(0, 40))).toBe(c.ok);
});

it("never hands on words that are not the signed ones or that nobody may be shown", async () => {
  const hash = (t: string) => createHash("sha256").update(t).digest("hex");
  for (const [said, digest] of [[words + " ", v2.wordsDigest], ["a\u001b[2Jb", hash("a\u001b[2Jb")], ["a\u202eb", hash("a\u202eb")], ["x".repeat(1001), hash("x".repeat(1001))], [" ", hash(" ")]]) {
    const { out } = await ask({ ...v2, words: said, wordsDigest: digest });
    expect(out).toMatchObject({ state: "committed", decision: "REJECTED", words: { state: "unproven", digest } });
    expect(JSON.stringify(out)).not.toContain('"text"');
  }
});

it.each([
  ["an approval with words", { ...v2, decision: "APPROVED" }],
  ["a withdrawn review in version 2", { version: v2.version, approvalId: v2.approvalId, revision: v2.revision, executes: false, decision: "INVALIDATED", committed: false }],
  ["words without a digest", { ...v2, wordsDigest: undefined }],
  ["a digest of another form", { ...v2, wordsDigest: v2.wordsDigest.toUpperCase() }],
  ["words that are no text", { ...v2, words: 5 }],
  ["words in version 1", { ...v2, version: "artifact-review.v1" }],
  ["one field more", { ...v2, note: "x" }],
])("denies %s", async (_n, body) => { expect((await ask(body)).out.state).toBe("denied"); });

it("takes the longest words, and with the switch off no longer answer than before", async () => {
  const long = "\u{1F44D}".repeat(1000);
  const body = { ...v2, words: long, wordsDigest: createHash("sha256").update(long).digest("hex") };
  expect((await ask(body)).out).toMatchObject({ words: { state: "read", text: long } });
  expect((await ask({ ...body, pad: "x".repeat(5000) })).out.state).toBe("denied");
  const plain = { version: "artifact-review.v1", approvalId: v2.approvalId, revision: v2.revision, executes: false, decision: "REJECTED", committed: true, receiptRef, decidedAtMs: 1 };
  expect((await ask(plain)).out).toEqual({ state: "committed", approvalId: v2.approvalId, revision: v2.revision, decision: "REJECTED", receiptRef, decidedAtMs: 1, authorizes: false });
});
