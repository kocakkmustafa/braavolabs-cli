import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { canonical } from "../../daemon/executor-client";
import { executorKeyStore } from "../../daemon/executor-key-store";
import { memorySecrets } from "../../test-support/memory-secrets";
import { createRelayTransport } from "../relay-transport";
import { invalidateSession } from "../client";
import { setLocale } from "../locale";
import { setSecretBackend } from "../secret-store";

const base = "https://braavolabs.com/api/v1";
const handle = "19".repeat(32);
const qrText = "BRAAVO-PAIR|1|" + "ab".repeat(32);
const link = "braavolabs://pair/v1#" + "ab".repeat(32);
const challengeHash = "262f0680ca73afd9dd2d50e514ee02eb3df617d2ace1252a167a586efb6d1f2b";
const fingerprint = "bafa52ea561cd9d79975130a8e818c06ddf4ae3d82b108c561caf1aa11ffeb33";
const intentId = "45".repeat(32);
const device = { deviceId: "phone3", keyId: "key3" };
const event = { type: "approval-request", actionId: "local", kind: "edit", dialogText: "Review" } as const;
const answers = ["PAIR", "REVIEW", fingerprint, "APPROVE", "CHECK"];

function fixture(input = answers) {
  const cfg = { apiUrl: base, token: "test" };
  const now = Date.now();
  const expiresAtMs = now + 120_000;
  const row = { ...device, fingerprint, intentId, expiresAtMs };
  const replies: Record<string, unknown> = {
    "pairing-session": { handle }, issue: { qrText, link, expiresAtMs }, review: row,
    decide: { decision: "APPROVE", validUntil: now + 60_000 }, status: { ...row, expiresAtMs: now + 250_000 },
    list: { devices: [device] }, revoke: device,
  };
  const calls: Array<{ url: string; op: string; body: any; init: RequestInit }> = [];
  const screens: string[] = [];
  const told: string[] = [];
  const prompts = vi.fn(async () => prompts.mock.calls.length === 1 ? "initial" : "fresh");
  const responses = [...input];
  let ready!: () => void;
  const active = new Promise<void>(resolve => { ready = resolve; });
  let answer: (value: string) => void;
  let hook = (_: string) => {};
  const transport = createRelayTransport({
    cfg,
    owner: { input: async (signal, screen) => {
      screens.push(screen);
      hook("prompt" + screens.length);
      if (responses.length) return responses.shift()!;
      ready();
      return new Promise<string>((resolve, reject) => {
        answer = resolve;
        signal.addEventListener("abort", () => reject(new Error()), { once: true });
      });
    } },
    fetchImpl: async (url, init) => {
      const op = url.split("/").pop()!;
      if (op === "commands") return new Response(new ReadableStream());
      calls.push({ op, url, init, body: JSON.parse(init.body) });
      hook(op);
      if (op === "grant" && !(replies.grant instanceof Promise) && typeof replies.grant === "number") return Response.json({}, { status: replies.grant });
      if (op === "events" && !replies.events) return Response.json({}, { status: 202 });
      const reply = await replies[op];
      if (reply instanceof Response) return reply;
      return Response.json(reply, { status: op === "pairing-session" ? 201 : 200 });
    },
  });
  const detach = transport.subscribeCommands("relay", () => {});
  return {
    open: () => transport.openOwner(prompts, text => told.push(text)), told, send: (actionId = "local") => transport.postEvent("relay", { ...event, actionId }),
    ask: (assignment: string, request: string) => transport.askGrant(assignment, request),
    detach, cfg, screens, replies, calls, prompts, active, answer: (value: string) => answer(value),
    hook: (fn: typeof hook) => { hook = fn; }, ops: () => calls.map(c => c.op),
  };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it("uses the v1 digest, fresh decision, original status and another live proof on each mirror", async () => {
  const f = fixture();
  const done = f.open();
  await f.active;
  expect(f.screens[1]).toContain(qrText);
  expect(f.screens.join("")).not.toContain(link);
  expect(f.screens[2]).not.toContain(fingerprint);
  expect(f.prompts).toHaveBeenCalledTimes(2);
  expect(f.calls[2].body).toEqual({ challengeHash });
  expect(f.calls[3].body).toEqual({ decision: "APPROVE", intentId, fingerprint, password: "fresh" });
  expect(f.calls[4].body).toEqual({ challengeHash, intentId });
  await f.send();
  await f.send("next");
  expect(f.ops()).toEqual(["pairing-session", "issue", "review", "decide", "status", "status", "events", "status", "events"]);
  expect(f.calls[6].body).toEqual(event);
  for (const { op, url, body, init } of f.calls.slice(1)) {
    expect(init.headers).toEqual({ Authorization: "Bearer test", "Content-Type": "application/json", "X-Braavo-Pairing-Handle": handle });
    expect(init.redirect).toBe("error");
    expect(init.method).toBe("POST");
    expect(url).toBe(base + (op === "events" ? "/relay/sessions/relay/events" :
      "/device-pairing/v1/" + (op === "issue" ? op : "delegation/" + op)));
    expect(JSON.stringify(body)).not.toContain(handle);
  }
  f.answer("STOP");
  expect(await done).toBe(true);
  // DGR-04: once the owner session is over there is no mirror, and approval requests are refused rather than sent to the account relay.
  const before = f.calls.length;
  await expect(f.send("ordinary")).rejects.toThrow("Owner mirror unavailable");
  expect(f.calls.length).toBe(before);
  f.detach();
});
it("allows explicit denial with its own password and no grant", async () => {
  const f = fixture([...answers.slice(0, 3), "DENY"]);
  f.replies.decide = { decision: "DENY" };
  expect(await f.open()).toBe(true);
  expect(f.calls.at(-1)?.body).toEqual({ intentId, fingerprint, decision: "DENY", password: "fresh" });
  expect(f.ops()).not.toContain("status");
  f.detach();
});
it.each(["wrong", "CANCEL", "", fingerprint.toUpperCase()])("refuses an unverified phone fingerprint %s", async bad => {
  const f = fixture(["PAIR", "REVIEW", bad, "APPROVE"]);
  expect(await f.open()).toBe(false);
  expect(f.ops()).toEqual(["pairing-session", "issue", "review"]);
  expect(f.prompts).toHaveBeenCalledTimes(1);
  f.detach();
});
it.each(["link", "review", "expiry", "intent", "fingerprint", "deviceId", "keyId", "grant", "status", "extra", "duplicate", "switch", "cancel"])("fails closed on %s", async reason => {
  const f = fixture();
  const live = f.replies.status as Record<string, unknown>;
  if (reason === "link") f.replies.issue = { ...(f.replies.issue as object), link: link + "x" };
  if (reason === "review") f.replies.review = { ...live, deviceId: "bad\u001b" };
  if (reason === "expiry") live.expiresAtMs = Date.now();
  if (reason === "intent") live.intentId = "cd".repeat(32);
  if (["deviceId", "keyId", "fingerprint"].includes(reason)) live[reason] = "cd".repeat(32);
  if (reason === "extra") live.extra = "bad";
  if (reason === "duplicate") f.replies.status = new Response('{"keyId":"other",' + JSON.stringify(live).slice(1), { headers: { "Content-Type": "application/json" } });
  if (reason === "status") f.replies.status = new Response("", { status: 403 });
  if (reason === "grant") f.replies.decide = { decision: "APPROVE", validUntil: Date.now() - 1 };
  if (reason === "switch") f.hook(op => { if (op === "prompt4") invalidateSession(f.cfg); });
  if (reason === "cancel") f.hook(op => { if (op === "review") f.detach(); });
  expect(await f.open()).toBe(false);
  expect(await f.open()).toBe(false);
  expect(f.ops()).not.toContain("events");
  if (["switch", "cancel"].includes(reason)) expect(f.ops()).not.toContain("decide");
  f.detach();
});
it.each(["expiry", "logout", "revocation", "changed", "end"])("does not mirror after %s", async change => {
  const f = fixture();
  const done = f.open();
  await f.active;
  if (change === "expiry") vi.setSystemTime(Date.now() + 255_000);
  if (change === "logout") invalidateSession(f.cfg);
  if (change === "revocation") f.replies.status = new Response(null, { status: 403 });
  if (change === "changed") (f.replies.status as any).expiresAtMs += 1;
  if (change === "end") f.hook(op => { if (op === "status") f.detach(); });
  await expect(f.send()).rejects.toThrow("Owner mirror unavailable");
  expect(await done).toBe(false);
  expect(f.ops()).not.toContain("events");
  f.detach();
});
it.each(["REVOKE", "CANCEL"])("requires exact revoke confirmation %s", async confirmation => {
  const f = fixture(["LIST", "REVOKE 1", confirmation]);
  expect(await f.open()).toBe(confirmation === "REVOKE");
  if (confirmation === "REVOKE") expect(f.calls.at(-1)?.body).toEqual({ ...device, confirmed: true });
  else expect(f.ops()).not.toContain("revoke");
  expect(f.ops()).not.toContain("status");
  f.detach();
});
it("revokes the current pair and erases the owner session", async () => {
  const f = fixture([...answers, "REVOKE", "REVOKE"]);
  expect(await f.open()).toBe(true);
  expect(f.ops().slice(-2)).toEqual(["status", "revoke"]);
  expect(await f.open()).toBe(false);
  f.detach();
});
it("a stale status read cannot cancel confirmed revocation or authorize a late mirror", async () => {
  const f = fixture();
  const done = f.open();
  await f.active;
  const live = f.replies.status;
  let release!: () => void;
  f.replies.status = new Promise(resolve => { release = () => resolve(live); });
  const sending = expect(f.send()).rejects.toThrow("Owner mirror unavailable");
  expect(f.ops().at(-1)).toBe("status");
  f.answer("REVOKE");
  await vi.waitFor(() => expect(f.screens).toHaveLength(7));
  release();
  await sending;
  f.answer("REVOKE");
  expect(await done).toBe(true);
  expect(f.ops().filter(op => op === "revoke")).toHaveLength(1);
  expect(f.ops()).not.toContain("events");
  f.detach();
});
it("cancels an in-flight mirror independently from the revoke request", async () => {
  const f = fixture();
  const done = f.open();
  await f.active;
  let release!: () => void;
  f.replies.events = new Promise(resolve => { release = () => resolve(Response.json({}, { status: 202 })); });
  const sending = expect(f.send()).rejects.toThrow("Owner mirror unavailable");
  await vi.waitFor(() => expect(f.ops().at(-1)).toBe("events"));
  const request = f.calls.at(-1)!;
  f.answer("REVOKE");
  await vi.waitFor(() => expect(request.init.signal?.aborted).toBe(true));
  release();
  await sending;
  f.answer("REVOKE");
  expect(await done).toBe(true);
  expect(f.ops().at(-1)).toBe("revoke");
  f.detach();
});
it("uses live session status after a completed enrollment grant window", async () => {
  const f = fixture();
  f.hook(step => { if (step === "prompt5") vi.setSystemTime(Date.now() + 130_000); });
  const done = f.open();
  await f.active;
  await f.send();
  expect(f.ops().slice(-2)).toEqual(["status", "events"]);
  f.answer("STOP");
  expect(await done).toBe(true);
  f.detach();
});
it.each(["issue", "review", "decide", "status", "revoke"])("no retry after refused %s", async step => {
  const f = fixture([...answers, "REVOKE", "REVOKE"]);
  f.replies[step] = new Response(null, { status: 403 });
  expect(await f.open()).toBe(false);
  expect(await f.open()).toBe(false);
  expect(f.ops().filter(op => op === step)).toHaveLength(1);
  expect(f.ops().at(-1)).toBe(step);
  f.detach();
});

it("presents LINK only on request and keeps the original proof and fresh confirmation", async () => {
  const f = fixture(["LINK", ...answers.slice(1)]);
  const done = f.open();
  await f.active;
  expect(f.screens[0]).toContain("LINK");
  expect(f.screens[1].split("\n").at(-1)).toBe(link);
  expect(f.screens.filter(s => s.includes(link))).toHaveLength(1);
  expect(f.screens.join("")).not.toContain(qrText);
  expect(f.screens[2]).not.toContain(fingerprint);
  expect(f.calls[2].body).toEqual({ challengeHash });
  expect(f.calls[3].body).toEqual({ decision: "APPROVE", intentId, fingerprint, password: "fresh" });
  expect(f.ops()).toEqual(["pairing-session", "issue", "review", "decide", "status"]);
  expect(JSON.stringify(f.calls)).not.toContain(link);
  f.answer("STOP");
  expect(await done).toBe(true);
  f.detach();
});

it.each(["wrong", "expired", "switch", "cancel", "detach"])("retires LINK on %s", async reason => {
  const f = fixture(reason === "detach" ? ["LINK"] : ["LINK", "CANCEL"]);
  if (reason === "wrong") f.replies.issue = { qrText, link: link.replace("ab".repeat(32), "cd".repeat(32)), expiresAtMs: Date.now() + 60000 };
  if (reason === "expired") f.replies.issue = { qrText, link, expiresAtMs: Date.now() - 1 };
  if (reason === "switch") f.hook(op => { if (op === "issue") invalidateSession(f.cfg); });
  const done = f.open();
  if (reason === "detach") { await f.active; f.detach(); }
  expect(await done).toBe(false);
  expect(f.screens.join("").includes(link)).toBe(["cancel", "detach"].includes(reason));
  if (reason === "wrong") expect(f.screens).toHaveLength(1);
  expect(f.ops()).toEqual(["pairing-session", "issue"]);
  f.detach();
});

const receipt = { reviewOnly: true, approvalId: "p16_90f52c75-9136-4df9-b238-0cb28c5aa888",
  runId: "pr16_87a8bb97-9d40-4d92-9615-b97ff68f731e" };
it("requests one non-executable snapshot for the original enrollment after confirmation", async () => {
  const f = fixture([...answers, "REVIEW p1", "SEND", "REVIEW p1"]);
  f.replies["paired-review"] = Response.json(receipt, { status: 201 });
  expect(await f.open()).toBe(true);
  expect(f.ops().slice(-3)).toEqual(["status", "paired-review", "status"]);
  const [call] = f.calls.filter(c => c.op === "paired-review");
  expect(call.url).toBe(base + "/pipelines/p1/paired-review");
  expect(call.init.headers).toMatchObject({ "X-Braavo-Pairing-Handle": handle });
  expect(call.body).toEqual({ pairedStep: { ...device, challengeHash, surface: "cli",
    relaySessionId: "relay", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
  expect(f.screens.at(-1)).toContain(receipt.runId);
  f.detach();
});
it("signs the paired review, but no pairing request, while the caller switch is on (EK1-06)", async () => {
  const who = { tenantId: randomUUID(), userId: randomUUID() };
  setSecretBackend(memorySecrets().backend);
  vi.stubEnv("BRAAVO_CALLER_IDENTITY", "1");
  vi.stubGlobal("fetch", async () => Response.json({ id: who.userId, tenant: { id: who.tenantId } }));
  try {
    let publicKey = "";
    const key = await executorKeyStore({ apiUrl: base, actor: who, request: async (_method, _path, body: any) => {
      publicKey = body.publicKey;
      return { status: 201, body: { computerId: body.computerId, keyId: body.keyId } };
    } }).enroll();
    const f = fixture([...answers, "REVIEW p1", "SEND", "REVIEW p1"]);
    f.replies["paired-review"] = Response.json(receipt, { status: 201 });
    expect(await f.open()).toBe(true);
    const proof = (c: (typeof f.calls)[number]) => (c.init.headers as Record<string, string>)["x-braavo-caller"];
    expect(f.calls.filter(proof).map(c => c.op)).toEqual(["paired-review"]);
    const call = f.calls.find(proof)!;
    const [, , computerId, keyId, requestId, issuedAt, signature] = proof(call).split(".");
    expect([computerId, keyId]).toEqual([key.computerId, key.keyId]);
    const bodyHash = createHash("sha256").update(canonical(call.body)).digest("hex");
    const text = `["braavo.caller",1,"ES256","POST /pipelines/p1/paired-review","${who.tenantId}","${who.userId}","executor","${computerId}","${keyId}","${requestId}",${issuedAt},"${bodyHash}"]`;
    const point = Buffer.from(publicKey, "hex");
    const verifier = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
    expect(verify("sha256", Buffer.from(text), { key: verifier, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
    f.detach();
  } finally { vi.unstubAllEnvs(); vi.unstubAllGlobals(); }
});
it.each(["changed", "cancel", "path", "lost", "execution", "malformed"])("never retries or starts a run on %s", async fault => {
  const f = fixture([...answers, fault === "path" ? "REVIEW ../run" : "REVIEW p1", fault === "cancel" ? "CANCEL" : "SEND", "STOP"]);
  if (fault === "changed") f.hook(op => { if (op === "prompt7") f.replies.status = {}; });
  f.replies["paired-review"] = Response.json(fault === "malformed" ? { ...receipt, approvalId: "p16_" + "-".repeat(36) } : { ...receipt, reviewOnly: false }, { status: fault === "lost" ? 503 : 201 });
  await f.open();
  expect(f.ops().filter(op => op === "paired-review")).toHaveLength(["lost", "execution", "malformed"].includes(fault) ? 1 : 0);
  expect(f.ops()).not.toContain("run");
  expect(f.screens.join("")).not.toContain(receipt.runId);
  f.detach();
});

// MAL-02: BRAAVO_RUN_COST_CONSENT=1. The fake server applies the platform's rule on /paired-review.
const quoteId = "7e".repeat(32);
const verified = { status: "verified", upperBoundUsd: "2.000000", taskBudgetUsd: "2.000000", unverifiedReasons: [], quoteId };
const unbounded = { ...verified, status: "unbounded", upperBoundUsd: null, taskBudgetUsd: null };
function consentFixture(typed: string, quote: Record<string, unknown>, consentRequired = true, choice = "REVIEW p1") {
  vi.stubEnv("BRAAVO_RUN_COST_CONSENT", "1");
  const f = fixture([...answers, choice, typed, "STOP"]);
  f.replies["cost-quote"] = { quote, consentRequired };
  f.hook(op => {
    if (op !== "paired-review") return;
    const { pairedStep, costConsent, ...rest } = f.calls.at(-1)!.body;
    const ok = pairedStep && !Object.keys(rest).length && (consentRequired
      ? costConsent?.quoteId === quote.quoteId && costConsent.upperBoundUsd === quote.upperBoundUsd : costConsent === undefined);
    f.replies["paired-review"] = Response.json(ok ? receipt : { error: "refused" }, { status: ok ? 201 : 409 });
  });
  return f;
}
it.each([["2.000000", verified], ["unknown-unbounded", unbounded]])("sends the consent typed as %s beside the paired step", async (typed, quote) => {
  const f = consentFixture(typed, { ...quote, validUntil: new Date(Date.now() + 300_000).toISOString() });
  expect(await f.open()).toBe(true);
  expect(f.ops().slice(-4)).toEqual(["cost-quote", "status", "paired-review", "status"]);
  const [ask] = f.calls.filter(c => c.op === "cost-quote");
  expect(ask.url).toBe(base + "/pipelines/p1/cost-quote");
  expect(ask.body).toEqual({});
  const sent = f.calls.filter(c => c.op === "paired-review");
  expect(sent).toHaveLength(1);
  expect(Object.keys(sent[0].body)).toEqual(["pairedStep", "costConsent"]);
  expect(sent[0].body.costConsent).toEqual({ quoteId, upperBoundUsd: quote.upperBoundUsd });
  expect(f.screens[6]).toContain("Type " + typed);
  expect(f.screens[6]).toContain("Uses one run quota unit");
  if (quote === unbounded) expect(f.screens[6]).not.toMatch(/\$0|0\.000000/);
  expect(f.screens[7]).toContain(receipt.runId);
  f.detach();
});
it.each(["SEND", "2", "unknown", "", "CANCEL"])("typed %j is no approval of the limit", async typed => {
  const f = consentFixture(typed, verified);
  expect(await f.open()).toBe(true);
  expect(f.ops()).not.toContain("paired-review");
  expect(f.screens.at(-1)).toContain("Cancelled");
  f.detach();
});
it("an offer never outlives its pair: five minutes later the pair has ended and nothing is sent", async () => {
  const f = consentFixture("2.000000", verified);
  f.hook(op => { if (op === "prompt7") vi.setSystemTime(Date.now() + 300_000); });
  await f.open();
  expect(f.ops()).not.toContain("paired-review");
  expect(f.screens.join("")).not.toContain(receipt.runId);
  f.detach();
});
it("a server that asks for no consent gets the old body", async () => {
  const f = consentFixture("2.000000", verified, false);
  expect(await f.open()).toBe(true);
  expect(Object.keys(f.calls.find(c => c.op === "paired-review")!.body)).toEqual(["pairedStep"]);
  expect(f.screens.at(-1)).toContain(receipt.runId);
  f.detach();
});
it.each(["malformed", "expiry", "missing", "pairing", "stale"])("never sends twice or without consent on %s", async fault => {
  const f = consentFixture("2.000000", verified);
  if (fault === "malformed") f.replies["cost-quote"] = { quote: { ...verified, upperBoundUsd: null }, consentRequired: true };
  if (fault === "expiry") f.replies["cost-quote"] = { quote: { ...verified, validUntil: "later" }, consentRequired: true };
  if (fault === "missing") f.replies["cost-quote"] = new Response(null, { status: 404 });
  if (fault === "pairing") f.hook(op => { if (op === "prompt7") f.replies.status = {}; });
  if (fault === "stale") f.hook(op => { if (op === "paired-review") f.replies["paired-review"] = Response.json({ code: "cost-consent-stale" }, { status: 409 }); });
  expect(await f.open()).toBe(false);
  expect(f.ops().filter(op => op === "cost-quote")).toHaveLength(1);
  expect(f.ops().filter(op => op === "paired-review")).toHaveLength(fault === "stale" ? 1 : 0);
  expect(f.screens.join("")).not.toContain(receipt.runId);
  f.detach();
});
it("without the switch the prompt and the requests stay as they were", async () => {
  const f = fixture([...answers, "REVIEW p1", "SEND", "STOP"]);
  f.replies["paired-review"] = Response.json(receipt, { status: 201 });
  expect(await f.open()).toBe(true);
  expect(f.screens[6]).toBe(JSON.stringify(device) + "\nPipeline p1\nReview a snapshot only. Uses one run quota unit. No execution.\nSEND asks for the review, CANCEL does not.\nSEND / CANCEL");
  expect(f.ops()).not.toContain("cost-quote");
  expect(Object.keys(f.calls.find(c => c.op === "paired-review")!.body)).toEqual(["pairedStep"]);
  f.detach();
});
// EK2-04 / DGR-04: the phone's yes for a command on this computer is asked for through this session only.
const assignment = "22222222-2222-4222-8222-222222222222", request = "33333333-3333-4333-8333-333333333333";
it("asks the proven phone for one executor effect and may repeat the same request", async () => {
  const f = fixture();
  expect(await f.ask(assignment, request)).toBe("unavailable"); // before the owner opened the session
  const done = f.open();
  await f.active;
  const before = f.calls.length;
  for (const [status, answer] of [[409, "refused"], [500, "lost"], [201, "sent"]] as const) {
    f.replies.grant = status;
    expect(await f.ask(assignment, request)).toBe(answer);
  }
  expect(f.ops().slice(before)).toEqual(["status", "grant", "status", "grant", "status", "grant"]); // proven live before each
  const sent = f.calls.at(-1)!;
  expect(sent.url).toBe(base + "/executor/v1/assignments/" + assignment + "/grant");
  expect(sent.body).toEqual({ relaySessionId: "relay", surface: "cli", requestId: request, ...device, challengeHash });
  expect(sent.init.headers).toMatchObject({ "X-Braavo-Pairing-Handle": handle });
  // A step no terminal can ask for is named by the server; an unreadable refusal is only a refusal.
  for (const [body, answer] of [['{"error":"not_a_remote_command"}', "unsupported"], ['{"error":"desktop_required"}', "unsupported"], ['{"error":"refused"}', "refused"], ["<html>", "refused"]] as const) {
    f.replies.grant = new Response(body, { status: 409 });
    expect(await f.ask(assignment, request)).toBe(answer);
  }
  f.calls.length = before + 6;
  expect(await f.ask("../x", request)).toBe("refused");
  expect(await f.ask(assignment, "x")).toBe("refused");
  expect(f.calls).toHaveLength(before + 6);
  await f.send(); // a refused or lost ask does not end the approval mirror
  f.answer("STOP");
  expect(await done).toBe(true);
  const after = f.calls.length;
  expect(await f.ask(assignment, request)).toBe("unavailable");
  expect(f.calls).toHaveLength(after);
  f.detach();
});
it.each(["logout", "revoked", "other phone", "detached"])("asks nobody after %s", async change => {
  const f = fixture();
  const done = f.open();
  await f.active;
  if (change === "logout") invalidateSession(f.cfg);
  if (change === "revoked") f.replies.status = new Response("", { status: 403 });
  if (change === "other phone") (f.replies.status as Record<string, unknown>).deviceId = "phone4";
  if (change === "detached") f.detach();
  expect(await f.ask(assignment, request)).toBe("unavailable");
  expect(f.ops()).not.toContain("grant");
  f.detach();
  await done;
});

// MAL-02: after a yes no screen is left, so what became of the review is told beside them.
const notRequested = "The review was not requested.", notKnown = "It is not known whether the review was requested. Look at the list of runs before you ask again: braavo runs";
const broken = (code: string) => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }));
it.each([
  ["409, which also comes after the review was written", () => Response.json({}, { status: 409 }), notKnown],
  ["403", () => Response.json({}, { status: 403 }), notRequested],
  ["a closed port", () => broken("ECONNREFUSED"), notRequested],
  ["503", () => Response.json({}, { status: 503 }), notKnown],
  ["408", () => Response.json({}, { status: 408 }), notKnown],
  ["a broken line", () => broken("ECONNRESET"), notKnown],
  ["an answer nobody can read", () => new Response("<html>", { status: 201 }), notKnown],
] as const)("after SEND, %s: says what became of the review, once and without a second request", async (_name, reply, said) => {
  const f = fixture([...answers, "REVIEW p1", "SEND"]);
  f.hook(op => { if (op === "paired-review") f.replies["paired-review"] = reply(); });
  expect(await f.open()).toBe(false);
  expect(f.told).toEqual([said]);
  expect(f.ops().filter(op => op === "paired-review")).toHaveLength(1);
  f.detach();
});
it.each(["SEND", "CANCEL"])("nothing is told beside the screens when %s went well", async word => {
  const f = fixture([...answers, "REVIEW p1", word, "STOP"]);
  f.replies["paired-review"] = Response.json(receipt, { status: 201 });
  expect(await f.open()).toBe(true);
  expect(f.told).toEqual([]);
  f.detach();
});
it.each(["tr", "de", "ar"] as const)("the screens in %s hold no English beside the words to type", async lang => {
  setLocale(lang);
  try {
    const f = fixture([...answers, "REVIEW p1", "SEND", "REVOKE", "REVOKE"]);
    f.replies["paired-review"] = Response.json(receipt, { status: 201 });
    expect(await f.open()).toBe(true);
    expect(f.screens).toHaveLength(9);
    expect(f.screens.join(" ")).not.toMatch(/\b(the|this|and|only|requested|cancelled|phone|snapshot|quota|ends|shows|asks|unlinks)\b/);
    f.detach();
  } finally { setLocale("en"); }
});
it("the pair ends right after the review was requested: that it was requested is still told", async () => {
  const f = fixture([...answers, "REVIEW p1", "SEND"]);
  f.replies["paired-review"] = Response.json(receipt, { status: 201 });
  f.hook(op => { if (op === "paired-review") f.replies.status = {}; });
  expect(await f.open()).toBe(false);
  expect(f.told).toEqual(["Review requested only. " + receipt.runId + " " + receipt.approvalId]);
  f.detach();
});
