import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memorySecrets } from "../../test-support/memory-secrets";
import { setLocale } from "../../forge/locale";
import { canonical, executorClient, verifyWork, type EffectOutcome, type ExecutorClientOptions } from "../executor-client";
import { effectJournal } from "../executor-journal";
import { apiExecutorRequest, executorKeyStore, type ExecutorIdentity } from "../executor-key-store";
import { remoteEffects } from "../executor-remote";
import { RemoteExecGate } from "../remote-exec-authority";
import { executorStub, keyPair, tenantId, token, userId, type ExecutorStub } from "./executor-stub";
import { WINDOWS } from "../../test-support/platform";

// Every negative case is "the command does not run and nothing is settled".
const HASH = "ab".repeat(32);
let stub: ExecutorStub;
let me: ExecutorIdentity;
let dir: string;
let runs: string[];
beforeEach(async () => {
  stub = await executorStub();
  const request = apiExecutorRequest({ apiUrl: stub.url, token });
  me = await executorKeyStore({ apiUrl: stub.url, actor: { tenantId, userId }, request, backend: memorySecrets().backend }).enroll();
  dir = mkdtempSync(join(tmpdir(), "executor-"));
  runs = [];
  stub.calls.length = 0;
});
afterEach(async () => { await stub.close(); rmSync(dir, { recursive: true, force: true }); });

const quick = (_ms: number, signal?: AbortSignal) => new Promise<void>(r => { if (signal?.aborted) r(); else setTimeout(r, 3); });
function client(over: Partial<ExecutorClientOptions> = {}, outcome: () => Promise<EffectOutcome> | EffectOutcome = () => ({ outcome: "succeeded", resultHash: HASH })) {
  return executorClient({
    identity: me, request: apiExecutorRequest({ apiUrl: stub.url, token }), pins: stub.pins, journal: effectJournal(join(dir, "journal")), sleep: quick,
    prepare: work => ({ ok: true, start: async () => { runs.push(work.effectId); return outcome(); } }), ...over,
  });
}
const settles = () => stub.calls.filter(c => c === "settle").length;
const refused = async (over: Partial<ExecutorClientOptions> = {}, offer = stub.offer) => {
  const r = await client(over).run(offer);
  expect(runs).toEqual([]);
  expect(settles()).toBe(0);
  expect(stub.effect?.settled).toBeUndefined();
  return r.status === "not_run" ? r.reason : r.status;
};

describe("executor client", () => {
  it("claims, acknowledges, waits for the grant, runs once, settles and reads back", async () => {
    stub.grantAfter = 3;
    const c = client();
    const [offer] = await c.offers("run_1");
    const r = await c.run(offer);
    expect(r).toEqual({ status: "succeeded", effectId: stub.effect!.effectId });
    expect(runs).toHaveLength(1);
    expect(stub.effect!.settled).toEqual({ outcome: "succeeded", resultHash: HASH });
    expect(stub.calls.filter(x => x === "effect")).toHaveLength(4);
    expect(stub.calls.slice(0, 3)).toEqual(["offers", "claim", "report"]);
    expect(await c.recover()).toEqual([]);
  });

  it("reports a failed command as failed", async () => {
    const r = await client({}, () => ({ outcome: "failed", resultHash: HASH })).run(stub.offer);
    expect(r.status).toBe("failed");
    expect(stub.effect!.settled!.outcome).toBe("failed");
  });

  it("does not take an attempt without a pinned dispatch key", async () => {
    expect(await refused({ pins: {} })).toBe("no_dispatch_key");
    expect(stub.calls).toEqual([]);
  });

  it("gives a step back that it will never run, so that nothing blocks a new try", async () => {
    stub.tamper = w => { delete w.proof; return w; };
    expect(await client().run(stub.offer)).toEqual({ status: "not_run", reason: "malformed" });
    expect(stub.assignment!.ended).toBe(true);
    expect(stub.effect!.abandoned).toBe(true);
    expect(stub.calls.slice(-3)).toEqual(["report", "open", "abandon"]);
  });

  it("says so when the step could not be given back, and never releases one that may have run", async () => {
    stub.tamper = w => { delete w.proof; return w; };
    stub.fault.abandon = ["500", "500", "500", "500"];
    expect(await client().run(stub.offer)).toEqual({ status: "not_run", reason: "malformed", stuck: true });
    expect(stub.effect!.abandoned).toBeUndefined();
    // A lost answer of a release that counted is read back.
    stub.fault.abandon = ["after"];
    const [open] = (await client().openEffects("run_1"))!;
    expect(await client().release(open)).toBe(true);

    stub.assignment = undefined; stub.effect = undefined; stub.tamper = undefined; stub.calls.length = 0;
    expect((await client({}, () => ({ outcome: "unknown" })).run(stub.offer)).status).toBe("unknown");
    expect(stub.calls).not.toContain("abandon");
    expect(stub.assignment!.ended).toBe(false);
  });

  it("sends the end again until it counts, and does not trust an empty list before that", async () => {
    // Stopped right after the acknowledgement, before the server dispatched anything.
    const request = apiExecutorRequest({ apiUrl: stub.url, token }), stop = new AbortController();
    let lost = 1, ends = 0;
    const early = (): Partial<ExecutorClientOptions> => ({ signal: stop.signal, request: async (...a) => {
      const end = (a[2] as { event?: string } | undefined)?.event === "end";
      if (end && ends++ < lost) throw new Error("lost");
      const r = await request(...a);
      if (a[1] === "/reports" && !end) { stub.effect = undefined; stop.abort(); }
      return r;
    } });
    expect(await client(early()).run(stub.offer)).toEqual({ status: "not_run", reason: "stopped" });
    expect(ends).toBe(2);
    expect(stub.assignment!.ended).toBe(true);
  });

  it("says that the step may stay open when no end was answered", async () => {
    const request = apiExecutorRequest({ apiUrl: stub.url, token }), stop = new AbortController();
    expect(await client({ signal: stop.signal, request: async (...a) => {
      if ((a[2] as { event?: string } | undefined)?.event === "end") throw new Error("lost");
      const r = await request(...a);
      if (a[1] === "/reports") { stub.effect = undefined; stop.abort(); }
      return r;
    } }).run(stub.offer)).toEqual({ status: "not_run", reason: "stopped", stuck: true });
  });

  it.each(["written", "read"])("gives the step back also when the local safety record cannot be %s", async (fault) => {
    let back = 0;
    const broken = () => { throw new Error("not private"); };
    const has = fault === "read" ? broken : () => false;
    const r = await client({ onGiveBack: () => { back++; }, journal: { begin: broken, has, finish: broken, close: () => undefined, open: broken } }).run(stub.offer);
    expect(r).toEqual({ status: "not_run", reason: "journal_unavailable" });
    expect(stub.effect!.abandoned).toBe(true);
    expect(back).toBe(1);
    expect(runs).toEqual([]);
  });

  it("gives a step back at once for which nobody can be asked", async () => {
    stub.grantAfter = 1e9;
    let asks = 0;
    expect(await refused({ askGrant: async () => { asks++; return "stop"; } })).toBe("unsupported_step");
    expect(asks).toBe(1);
    expect(stub.effect!.abandoned).toBe(true);
  });

  it("does not wait for the phone's answer after the user interrupts it", async () => {
    const stop = new AbortController();
    stub.grantAfter = 1e9;
    const begun = Date.now();
    expect(await refused({ signal: stop.signal, askGrant: () => { setTimeout(() => stop.abort(), 50); return new Promise(() => undefined); } })).toBe("stopped");
    expect(Date.now() - begun).toBeLessThan(12_000);
    expect(stub.effect!.abandoned).toBe(true);
  }, 20_000);

  it("lets the runner ask again right before the start", async () => {
    const stop = new AbortController();
    let before: boolean | undefined, after: boolean | undefined;
    await client({ signal: stop.signal, prepare: (_work, deadline) => ({ ok: true, start: async () => {
      before = deadline.mayStart!(); stop.abort(); after = deadline.mayStart!();
      return { outcome: "failed", resultHash: HASH };
    } }) }).run(stub.offer);
    expect([before, after]).toEqual([true, false]);
  });

  it("refuses work without a dispatch proof or without a consumed grant", async () => {
    stub.tamper = w => { delete w.proof; return w; };
    expect(await refused()).toBe("malformed");
    stub.assignment = undefined;
    stub.tamper = w => { delete w.grant; return w; };
    expect(await refused()).toBe("malformed");
  });

  it.each<[string, (w: any) => void, string]>([
    ["effect id", w => { w.effectId = me.computerId; }, "bad_signature"],
    ["effect hash", w => { w.effectHash = HASH; }, "bad_signature"],
    ["expiry", w => { w.proof.expiresAtMs += 1; }, "bad_signature"],
    ["step digest", w => { w.proof.stepDigest = HASH; }, "bad_signature"],
    ["command", w => { w.step.input.command = "ssh deploy@build.example reboot"; }, "step_changed"],
    ["step name", w => { w.step.name = "Other"; }, "step_changed"],
    ["key id", w => { w.proof.kid = "kid-2"; }, "unknown_key"],
    ["inherited key id", w => { w.proof.kid = "constructor"; }, "unknown_key"],
    ["computer field", w => { w.computerId = w.effectId; }, "other_computer"],
    ["extra field", w => { w.extra = 1; }, "malformed"],
    ["proof version", w => { w.proof.version = 1; }, "other_version"],
    ["proof without a version", w => { delete w.proof.version; }, "other_version"],
    ["grant", w => { w.grant.approvalId = "approval_2"; }, "bad_signature"],
    ["start window", w => { w.grant.startWithinMs += 1; }, "bad_signature"],
    ["status", w => { w.status = "settled"; }, "malformed"],
    ["zero start window", w => { w.grant.startWithinMs = 0; }, "malformed"],
  ])("refuses a changed %s", async (_name, change, reason) => {
    stub.tamper = w => { change(w); return w; };
    expect(await refused()).toBe(reason);
  });

  const other = "99999999-9999-4999-8999-999999999999";
  it.each<[string, (c: any) => void, ((w: any) => void) | undefined, string]>([
    ["tenant", c => { c.tenantId = "other"; }, undefined, "bad_signature"],
    ["user", c => { c.userId = "other"; }, undefined, "bad_signature"],
    ["computer", c => { c.computerId = other; }, undefined, "bad_signature"],
    ["assignment", c => { c.assignmentId = other; }, w => { w.assignmentId = other; }, "other_assignment"],
    ["run", c => { c.runId = "run_2"; }, w => { w.runId = "run_2"; }, "other_attempt"],
    ["step", c => { c.stepId = "step_2"; }, w => { w.stepId = "step_2"; }, "other_attempt"],
    ["attempt", c => { c.attempt = "2026-12-22T04:00:00.000Z"; }, w => { w.attempt = "2026-12-22T04:00:00.000Z"; }, "other_attempt"],
    ["session", c => { c.sessionId = other; }, w => { w.sessionId = other; }, "other_attempt"],
    ["old proof", c => { c.issuedAtMs -= 61_000; c.expiresAtMs -= 61_000; }, undefined, "proof_time"],
    ["future proof", c => { c.issuedAtMs += 20_000; c.expiresAtMs += 20_000; }, undefined, "proof_time"],
    ["longer proof", c => { c.expiresAtMs += 60_000; }, undefined, "proof_time"],
  ])("refuses a genuinely signed proof for another %s", async (_name, claims, body, reason) => {
    stub.claims = claims;
    if (body) stub.tamper = w => { body(w); return w; };
    expect(await refused()).toBe(reason);
  });

  it("refuses a proof signed by another key under the pinned kid", async () => {
    expect(await refused({ pins: { "kid-1": keyPair().raw } })).toBe("bad_signature");
  });

  it("does not start at or after the server's start limit, on either clock", async () => {
    // Signed 4 s ahead (5 s are allowed), so that the start limit is reached before the proof itself is too old.
    stub.claims = c => { c.issuedAtMs += 4_000; c.expiresAtMs += 4_000; };
    for (const clock of ["mono", "now"] as const) {
      stub.assignment = undefined;
      let skew = 0;
      stub.tamper = w => { skew = stub.startWithinMs; return w; };
      expect(await refused(clock === "mono" ? { mono: () => performance.now() + skew } : { now: () => Date.now() + skew })).toBe("too_late");
    }
  });

  it("never trusts a start window longer than one lease", async () => {
    stub.startWithinMs = 600_000;
    let skew = 0;
    stub.tamper = w => { skew = 15_000; return w; };
    expect(await refused({ mono: () => performance.now() + skew })).toBe("too_late");
  });

  it("checks the limit again after the journal was written, and closes the entry as not run", async () => {
    let skew = 0;
    const journal = effectJournal(join(dir, "journal"));
    const slow = { ...journal, begin: (e: Parameters<typeof journal.begin>[0]) => { const ok = journal.begin(e); skew = 60_000; return ok; } };
    expect(await refused({ journal: slow, mono: () => performance.now() + skew })).toBe("too_late");
    expect(journal.open()).toEqual([]);
  });

  it("does not start when the lease was refused", async () => {
    stub.grantAfter = 1_000_000;
    // Heartbeats are refused from the second one on.
    const beats = () => stub.calls.filter(c => c === "report").length;
    const watch = setInterval(() => { if (beats() >= 1) stub.reportStatus = 409; }, 1);
    try { expect(await refused()).toBe("lease_lost"); } finally { clearInterval(watch); }
  });

  it("keeps the lease when a heartbeat reply was lost", async () => {
    stub.fault.report = ["after", "500"];
    stub.grantAfter = 10;
    expect((await client().run(stub.offer)).status).toBe("succeeded");
  });

  it("keeps a running lease through lost replies, server errors and one database conflict", async () => {
    stub.fault.report = ["ok", "after", "500", "409", "ok", "409"];
    stub.grantAfter = 80;
    expect((await client().run(stub.offer)).status).toBe("succeeded");
    expect(stub.fault.report).toEqual([]);
    expect(stub.assignment!.sequence).toBeGreaterThan(3);
  });

  it("gives a report a short limit and repeats an unanswered one well inside the lease", async () => {
    const request = apiExecutorRequest({ apiUrl: stub.url, token });
    const limits: (number | undefined)[] = [], waits: number[] = [];
    let n = 0, stalled = false;
    stub.grantAfter = 40;
    await client({
      request: async (...a) => { if (a[1] === "/reports") { limits.push(a[3]); if (++n === 2) { stalled = true; throw new Error("stalled"); } } return request(...a); },
      sleep: (t, signal) => { if (stalled && t !== 1_000) { waits.push(t); stalled = false; } return quick(t, signal); },
    }).run(stub.offer);
    expect(limits[0]).toBeUndefined(); // nothing runs before the first one: the normal limit
    expect(Math.max(...limits.slice(1).map(x => x ?? Number.POSITIVE_INFINITY)) + 5_000 + 500).toBeLessThan(15_000);
    expect(waits).toEqual([500]);
  });

  it("claims again with the current revision when only the session moved on", async () => {
    const old = { ...stub.offer, revision: stub.offer.revision - 1 };
    expect((await client().run(old)).status).toBe("succeeded");
    expect(stub.calls.slice(0, 3)).toEqual(["claim", "offers", "claim"]);
  });

  it("says in the chosen language when the server lacks this feature or its answer cannot be read", async () => {
    setLocale("tr");
    try {
      await expect(client({ request: async () => ({ status: 404, body: {} }) }).offers("run_1")).rejects.toThrow(/bu sunucuda kullanılamıyor/);
      await expect(client({ request: async () => ({ status: 200, body: {} }) }).offers("run_1")).rejects.toThrow(/yanıtı okunamadı/);
    } finally { setLocale("en"); }
  });

  it.each([[409, ["claim"]], [201, ["claim"]]])("takes nothing when the user interrupts during a claim answered %i", async (status, calls) => {
    const request = apiExecutorRequest({ apiUrl: stub.url, token }), stop = new AbortController();
    if (status === 409) stub.fault.claim = ["409"];
    expect(await refused({ signal: stop.signal, request: async (...a) => { const r = await request(...a); if (a[1] === "/claims") stop.abort(); return r; } })).toBe("stopped");
    expect(stub.calls).toEqual(calls);
  });

  it("does not send the first report again after the user interrupts it", async () => {
    const request = apiExecutorRequest({ apiUrl: stub.url, token }), stop = new AbortController();
    const reports: unknown[] = [];
    expect(await refused({ signal: stop.signal, request: async (...a) => {
      if (a[1] !== "/reports") return request(...a);
      reports.push((a[2] as { event: string }).event); stop.abort(); throw new Error("stalled");
    } })).toBe("stopped");
    expect(reports.filter(r => r === "running")).toHaveLength(1);
    expect(reports.slice(1)).toEqual(["end", "end", "end", "end"]); // the step given back, as long as nobody answers
  });

  it("does not claim another attempt or a step that is no longer offered", async () => {
    expect(await refused({}, { ...stub.offer, attempt: "2026-12-22T01:00:00.000Z" })).toBe("claim_refused");
    expect(stub.assignment).toBeUndefined();
  });

  it("stops before the start when the user interrupts", async () => {
    const stop = new AbortController();
    stub.tamper = w => { stop.abort(); return w; };
    expect(await refused({ signal: stop.signal })).toBe("stopped");
  });

  it("gives up without running when no grant comes", async () => {
    stub.grantAfter = 1_000_000;
    expect(await refused({ waitMs: 60 })).toBe("no_grant");
  });

  it("does not claim twice after a lost claim reply", async () => {
    stub.fault.claim = ["after"];
    expect(await refused()).toBe("claim_unknown");
    expect(stub.calls).toEqual(["claim"]);
  });

  it("reads the effect again after a lost reply and still runs once", async () => {
    stub.fault.effect = ["after", "500"];
    expect((await client().run(stub.offer)).status).toBe("succeeded");
    expect(runs).toHaveLength(1);
  });

  it("asks for the phone grant once it was sent, retries a refusal, never repeats an unanswered ask", async () => {
    for (const [answers, asks] of [[["retry", "sent"], 2], [["lost"], 1]] as const) {
      stub.assignment = undefined;
      stub.grantAfter = 40;
      let t = 0, n = 0;
      const seen: string[] = [];
      const r = await client({ mono: () => (t += 700), waitMs: 1e9, prepare: () => ({ ok: false, reason: "test" }), askGrant: async id => {
        seen.push(id);
        const a = answers[n++];
        if (a === "lost") throw new Error("timeout");
        return (a ?? "sent") as "sent" | "retry";
      } }).run(stub.offer);
      expect(r).toEqual({ status: "not_run", reason: "test" });
      expect(seen).toEqual(Array(asks).fill(stub.assignment!.id));
    }
  });

  it("runs nothing when the local decision refuses", async () => {
    expect(await refused({ prepare: () => ({ ok: false, reason: "target_not_allowed_here" }) })).toBe("target_not_allowed_here");
  });

  it("resolves a lost settlement reply by reading back, without running again", async () => {
    stub.fault.settle = ["after"];
    expect((await client().run(stub.offer)).status).toBe("succeeded");
    expect(runs).toHaveLength(1);
    expect(settles()).toBe(1);
  });

  it("sends the settlement again when it never arrived", async () => {
    stub.fault.settle = ["before"];
    expect((await client().run(stub.offer)).status).toBe("succeeded");
    expect(settles()).toBe(2);
    expect(runs).toHaveLength(1);
  });

  it("reports unknown while the settlement cannot be confirmed, and a restart only finishes the reporting", async () => {
    stub.fault.settle = ["before", "before", "before"];
    expect((await client().run(stub.offer)).status).toBe("unknown");
    const next = client(); // a new process: new connection id
    expect(await next.recover()).toEqual([{ status: "succeeded", effectId: stub.effect!.effectId }]);
    expect(await next.recover()).toEqual([]);
    expect(runs).toHaveLength(1);
  });

  it("never reports success when the server recorded something else", async () => {
    stub.fault.settle = ["before", "before", "before"];
    await client().run(stub.offer);
    stub.effect!.settled = { outcome: "succeeded", resultHash: "cd".repeat(32) };
    expect((await client().recover())[0].status).toBe("unknown");
  });

  it("does not believe a settlement answer about another effect", async () => {
    const request = apiExecutorRequest({ apiUrl: stub.url, token });
    const lying: typeof request = async (method, path, body) => {
      const r = await request(method, path, body);
      return path === "/settlements" || path.startsWith("/effects/") ? { status: 200, body: { ...(r.body as object), effectHash: HASH } } : r;
    };
    expect((await client({ request: lying }).run(stub.offer)).status).toBe("unknown");
  });

  it("does not settle an unknown outcome or a crash of the runner, and never runs it again", async () => {
    for (const outcome of [() => ({ outcome: "unknown" as const }), () => Promise.reject(new Error("lost"))]) {
      runs.length = 0;
      stub.assignment = undefined; stub.effect = undefined;
      expect((await client({}, outcome).run(stub.offer)).status).toBe("unknown");
      expect(settles()).toBe(0);
      // The same effect offered again to a restarted client:
      stub.assignment = undefined;
      expect((await client().run(stub.offer)).status).toBe("unknown");
      expect(runs).toHaveLength(1);
      expect((await client().recover()).at(-1)!.status).toBe("unknown");
      expect(settles()).toBe(0);
    }
  });

  it("does not run the same effect again in one process even if the journal is gone", async () => {
    const c = client({}, () => ({ outcome: "unknown" }));
    await c.run(stub.offer);
    for (const f of readdirSync(join(dir, "journal"))) rmSync(join(dir, "journal", f));
    stub.assignment = undefined;
    expect((await c.run(stub.offer)).status).toBe("unknown");
    expect(runs).toHaveLength(1);
  });

  it("lets only one of two processes start an effect", async () => {
    const journal = effectJournal(join(dir, "journal"));
    const blind = { ...journal, has: () => false }; // both passed the first look
    await client({ journal: blind }, () => ({ outcome: "unknown" })).run(stub.offer);
    stub.assignment = undefined;
    expect((await client({ journal: blind }).run(stub.offer)).status).toBe("unknown");
    expect(runs).toHaveLength(1);
  });

  it("does not run when the start cannot be recorded", async () => {
    const journal = effectJournal(join(dir, "journal"));
    expect(await refused({ journal: { ...journal, begin: () => { throw new Error("disk full"); } } })).toBe("journal_unavailable");
  });

  it("reports an effect the owner abandoned as abandoned, never as success", async () => {
    await client({}, () => { stub.effect!.abandoned = true; return { outcome: "succeeded", resultHash: HASH }; }).run(stub.offer)
      .then(r => expect(r.status).toBe("abandoned"));
  });

  it("digests a step like the platform and refuses what is not JSON", () => {
    expect(canonical({ b: [1, { d: null, c: "é" }], a: true })).toBe('{"a":true,"b":[1,{"c":"é","d":null}]}');
    expect(() => canonical({ a: undefined })).toThrow();
    expect(() => canonical(Number.NaN)).toThrow();
  });
});

// The platform's own vectors, copied byte for byte from its executor-contract.
describe("dispatch proof v2 vectors", () => {
  const vectors = JSON.parse(readFileSync(join(__dirname, "fixtures", "dispatch-proof.v2.json"), "utf8")) as {
    actor: { tenantId: string; userId: string }; kid: string; publicKey: string; nowMs: number;
    accepted: { name: string; canonical: string; work: any }[]; refused: { name: string; work: any }[];
  };
  const check = (work: any) => verifyWork(work, { actor: vectors.actor, computerId: "11111111-1111-8111-8111-111111111111",
    assignmentId: "22222222-2222-4222-8222-222222222222", pins: { [vectors.kid]: vectors.publicKey }, now: vectors.nowMs,
    offer: { runId: "run_1", stepId: "step_1", attempt: "2025-12-22T00:00:00.000Z", sessionId: "44444444-4444-4444-8444-444444444444", revision: 1 } });
  const decide = (work: any) => remoteEffects({ computerId: work.computerId, gate: new RemoteExecGate(work.computerId), targets: ["ssh:x"], find: () => "/x" })(work, { startBefore: Date.now() + 9_000 });

  it.each(vectors.accepted.map(v => [v.name, v] as const))("verifies %s, and still never runs a screen action here", (_name, v) => {
    expect(canonical((v.work as any).step)).toBe(v.canonical);
    expect(check(v.work).ok).toBe(true);
    expect(decide(v.work)).toEqual({ ok: false, reason: "unsupported_step" });
  });
  it.each(vectors.refused.map(v => [v.name, v] as const))("runs nothing for: %s", (_name, v) => {
    const r = check(v.work);
    // A genuinely signed but wrong screen action is refused as a step this client cannot do.
    if (r.ok) expect(decide(v.work)).toEqual({ ok: false, reason: "unsupported_step" });
    else expect(r.reason).toMatch(/^(malformed|other_version|bad_signature|proof_time|step_changed)$/);
  });
  it("tells another version apart and refuses it before the signature", () => {
    const reasons = Object.fromEntries(vectors.refused.map(v => { const r = check(v.work); return [v.name, r.ok ? "ok" : r.reason]; }));
    expect(reasons).toMatchObject({ "the old proof: signed as version 1, no version": "other_version", "signed as version 1 but called version 2": "bad_signature",
      "signed as version 2 but called version 1": "other_version", "a version nobody knows": "other_version", "another grant than the signed one": "bad_signature",
      "a longer start window than the signed one": "bad_signature", "no grant": "malformed", "no proof": "malformed", "a window longer than 60 s": "proof_time" });
  });
});

describe("executor journal", () => {
  const effect = { effectId: "11111111-1111-4111-8111-111111111111", effectHash: HASH, assignmentId: "22222222-2222-4222-8222-222222222222", connectionId: "33333333-3333-4333-8333-333333333333" };
  it("is private and stores no command", () => {
    const j = effectJournal(join(dir, "j"));
    expect(j.begin(effect)).toBe(true);
    expect(j.begin(effect)).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "j", effect.effectId + ".begun"), "utf8"))).toEqual(effect);
    if (WINDOWS) return; // no such bits there: the folder is as private as the person's own folder it lies in
    chmodSync(join(dir, "j"), 0o755);
    expect(() => effectJournal(join(dir, "j"))).toThrow(/not private/);
    expect(() => j.begin({ ...effect, effectId: effect.assignmentId })).toThrow(/not private/);
  });
  // Links on Windows are of several kinds with rules of their own: these two are about the links of Unix.
  it.skipIf(process.platform === "win32")("refuses a linked journal folder, also when the folder above it is the link", () => {
    mkdirSync(join(dir, "elsewhere", "j"), { recursive: true, mode: 0o700 });
    symlinkSync(join(dir, "elsewhere", "j"), join(dir, "j"));
    expect(() => effectJournal(join(dir, "j"))).toThrow(/not private/);
    symlinkSync(join(dir, "elsewhere"), join(dir, "executor"));
    expect(() => effectJournal(join(dir, "executor", "j"))).toThrow(/not private/);
    expect(() => effectJournal(join(dir, "executor", "new"))).toThrow(/not private/);
    expect(readdirSync(join(dir, "elsewhere"))).toEqual(["j"]);
    symlinkSync(join(dir, "missing"), join(dir, "dangling"));
    writeFileSync(join(dir, "file"), "");
    for (const d of ["dangling", "file"]) expect(() => effectJournal(join(dir, d, "j"))).toThrow(/not private/);
  });
  it.skipIf(process.platform === "win32")("never follows a linked record: begun stays begun, a result or closing is not believed", () => {
    const j = effectJournal(join(dir, "j")), at = (kind: string) => join(dir, "j", `${effect.effectId}.${kind}`);
    symlinkSync(join(dir, "missing"), at("begun"));
    expect(j.has(effect.effectId)).toBe(true);
    expect(j.begin(effect)).toBe(false);
    rmSync(at("begun"));
    expect(j.begin(effect)).toBe(true);
    writeFileSync(join(dir, "forged"), JSON.stringify({ outcome: "succeeded", resultHash: HASH }));
    symlinkSync(join(dir, "forged"), at("done"));
    symlinkSync(join(dir, "forged"), at("closed"));
    expect(j.open()).toEqual([{ effectId: effect.effectId, effect, result: undefined }]);
  });
  it("treats a torn record as begun and unknown", () => {
    mkdirSync(join(dir, "j"), { mode: 0o700 });
    writeFileSync(join(dir, "j", effect.effectId + ".begun"), '{"effectId":');
    const j = effectJournal(join(dir, "j"));
    expect(j.begin(effect)).toBe(false);
    expect(j.open()).toEqual([{ effectId: effect.effectId, effect: undefined, result: undefined }]);
  });
});
