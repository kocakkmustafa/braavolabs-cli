import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { t } from "../forge/locale";
import type { EffectJournal, BegunEffect, EffectResult } from "./executor-journal";
import { executorStatement, uuid, type ExecutorActor, type ExecutorIdentity, type ExecutorRequest } from "./executor-key-store";

// EK2-04 b: the CLI side of the platform's executor contract v1
// (packages/api/src/modules/run/executor-contract.md). One offer at a time:
// claim, acknowledge, heartbeat, read the dispatched effect with a fresh
// signed `fetch`, verify the platform's dispatch proof against a pinned key,
// require the consumed execution grant, record, run once, settle, read back.
//
// Rule for every doubt: before the command starts, do nothing and do not
// settle, only give the step back; after it started, report unknown. Only a settlement the server
// reads back as this exact success is success. Nothing here runs twice: the
// journal entry is created exclusively and synced before the start, and a
// lost settlement reply is resolved by reading back, never by running.
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const rowId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const instant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
const ms = z.number().int().positive().max(8_640_000_000_000_000);

export const offerSchema = z.strictObject({
  runId: rowId, stepId: rowId, attempt: instant, sessionId: uuid, revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  // For a person to read before the start (BIL-02). Unsigned: it decides nothing here.
  about: z.strictObject({ task: z.string(), step: z.string(), effect: z.strictObject({ app: z.string(), op: z.string() }).nullable() }).optional(),
});
export type Offer = z.infer<typeof offerSchema>;

const base = {
  effectId: uuid, effectHash: hex64, assignmentId: uuid, computerId: uuid, runId: rowId, stepId: rowId, attempt: instant,
  sessionId: uuid, dispatchedAt: instant,
};
const workSchema = z.strictObject({
  status: z.literal("unknown"), ...base,
  step: z.strictObject({ stepIndex: z.number().int().nonnegative(), name: z.string(), input: z.unknown() }),
  proof: z.strictObject({
    version: z.literal(2), alg: z.literal("ES256"), kid: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), stepDigest: hex64, issuedAtMs: ms, expiresAtMs: ms,
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  }),
  // Required here even though the server omits it while EXECUTION_GRANTS is
  // off: this client never runs an effect without a consumed phone grant.
  grant: z.strictObject({ approvalId: z.string().min(1).max(200), startBy: instant, startWithinMs: z.number().int().positive() }),
});
export type Work = z.infer<typeof workSchema>;
const readbackSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("settled"), ...base, outcome: z.enum(["succeeded", "failed"]), resultHash: hex64, settledAt: instant }),
  z.strictObject({ status: z.literal("unknown"), ...base }),
  z.strictObject({ status: z.literal("abandoned"), ...base, settledAt: instant }),
]);

/** Sorted-key JSON without whitespace, exactly as the platform digests a step. */
export function canonical(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value !== "object") throw new Error("not JSON");
  return "{" + Object.entries(value).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v)).join(",") + "}";
}

export type WorkRefusal =
  | "malformed" | "other_version" | "unknown_key" | "bad_signature" | "other_computer" | "other_assignment" | "other_attempt"
  | "proof_time" | "step_changed";

/** Every check of the contract's "Dispatch proof" section. Pure. Returns the work only when all hold. */
export function verifyWork(body: unknown, expected: {
  actor: ExecutorActor; computerId: string; assignmentId: string; offer: Offer; pins: Readonly<Record<string, string>>; now: number;
}): { ok: true; work: Work } | { ok: false; reason: WorkRefusal } {
  const no = (reason: WorkRefusal) => ({ ok: false as const, reason });
  // Before the signature, and never a fall back to version 1: its text did not name the grant.
  const version = z.object({ proof: z.object({ version: z.unknown().optional() }) }).safeParse(body);
  if (version.success && version.data.proof.version !== 2) return no("other_version");
  const parsed = workSchema.safeParse(body);
  if (!parsed.success) return no("malformed");
  const w = parsed.data, p = w.proof, { actor, offer } = expected;
  const pin = Object.hasOwn(expected.pins, p.kid) ? expected.pins[p.kid] : undefined;
  if (!pin || !/^04[0-9a-f]{128}$/.test(pin)) return no("unknown_key");
  // Tenant, user and computer are this enrollment's own values, never the reply's.
  const statement = JSON.stringify(["braavo.executor-dispatch", 2, "ES256", p.kid, actor.tenantId, actor.userId, expected.computerId,
    w.assignmentId, w.effectId, w.effectHash, w.runId, w.stepId, w.attempt, w.sessionId, p.stepDigest,
    w.grant.approvalId, w.grant.startWithinMs, p.issuedAtMs, p.expiresAtMs]);
  try {
    const point = Buffer.from(pin, "hex");
    const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
    if (!verify("sha256", Buffer.from(statement, "utf8"), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(p.signature, "base64url"))) {
      return no("bad_signature");
    }
  } catch { return no("bad_signature"); }
  if (w.computerId !== expected.computerId) return no("other_computer");
  if (w.assignmentId !== expected.assignmentId) return no("other_assignment");
  if (w.runId !== offer.runId || w.stepId !== offer.stepId || w.attempt !== offer.attempt || w.sessionId !== offer.sessionId) return no("other_attempt");
  if (p.expiresAtMs !== p.issuedAtMs + Math.min(60_000, w.grant.startWithinMs) || expected.now > p.expiresAtMs || p.issuedAtMs > expected.now + 5_000) return no("proof_time");
  try {
    if (createHash("sha256").update(canonical({ stepIndex: w.step.stepIndex, name: w.step.name, input: w.step.input }), "utf8").digest("hex") !== p.stepDigest) {
      return no("step_changed");
    }
  } catch { return no("step_changed"); }
  return { ok: true, work: w };
}

/** What the command did. `unknown`: it may or may not have taken effect. */
export type EffectOutcome = EffectResult | { outcome: "unknown" };
export type Prepared = { ok: true; start: () => Promise<EffectOutcome> } | { ok: false; reason: string };

export type ExecutorResult =
  | { status: "succeeded" | "failed" | "unknown" | "abandoned"; effectId: string }
  /** `stuck`: nothing ran, but the server still holds the step as unknown and it blocks its run. */
  | { status: "not_run"; reason: string; stuck?: true };

export interface ExecutorClientOptions {
  identity: ExecutorIdentity;
  request: ExecutorRequest;
  pins: Readonly<Record<string, string>>;
  journal: EffectJournal;
  /** Decides locally whether this verified work may run. Must have no effect until `start` is called. */
  prepare: (work: Work, deadline: { startBefore: number; mayStart?: () => boolean }) => Prepared;
  /** Owner host's phone grant request (POST /assignments/:id/grant). "retry" = refused, may be asked again. */
  askGrant?: (assignmentId: string) => Promise<"sent" | "retry" | "stop">;
  /** The step is being given back, which can take a minute when the server does not answer. */
  onGiveBack?: () => void;
  now?: () => number;
  /** Monotonic milliseconds. */
  mono?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** How long to wait for the dispatch and the phone approval. */
  waitMs?: number;
}

const HEARTBEAT_MS = 5_000;
const LEASE_MS = 15_000;
const REPORT_LIMIT_MS = 4_500;
const RETRY_MS = 500;
const uncertain = (status: number) => status >= 500 || status === 408 || status === 429;

export function executorClient(o: ExecutorClientOptions) {
  const { identity: me, request, journal } = o;
  const now = o.now ?? Date.now;
  const mono = o.mono ?? (() => performance.now());
  const sleep = o.sleep ?? ((t: number, signal?: AbortSignal) => delay(t, undefined, { signal }).then(() => undefined, () => undefined));
  const connectionId = randomUUID(); // fresh per process start
  const ran = new Set<string>(); // also holds if the journal is deleted under us

  async function signed(op: string, connection: string, fields: (string | number)[]) {
    const issuedAtMs = now();
    return { computerId: me.computerId, keyId: me.keyId, connectionId: connection, issuedAtMs,
      signature: await me.sign(executorStatement(op, me, me.computerId, me.keyId, connection, ...fields, issuedAtMs)) };
  }
  /** undefined: no answer, or one that proves nothing. */
  async function attempt(...args: Parameters<ExecutorRequest>) {
    try {
      const r = await request(...args);
      return uncertain(r.status) ? undefined : r;
    } catch { return undefined; }
  }

  function heartbeat(assignmentId: string) {
    const stop = new AbortController();
    let sequence = 1, doubt = false, lost = false;
    async function beat(): Promise<void> {
      let resent = false;
      for (;;) {
        // Short limit: a stalled report must leave time for another one within the
        // lease. The first one gets the normal limit: nothing can run before it.
        const r = await attempt("POST", "/reports", { ...await signed("report", connectionId, [assignmentId, sequence, "running"]),
          assignmentId, sequence, event: "running" }, sequence === 1 ? undefined : REPORT_LIMIT_MS);
        if (!r) { doubt = true; return; }
        if (r.status === 200) { sequence++; doubt = false; return; }
        // A lost race in the server's database is the same 409 as a refusal: send once more.
        if (r.status === 409 && !resent) { resent = true; await sleep(RETRY_MS); continue; }
        // After a lost reply the server may already hold this sequence.
        if (doubt && r.status === 409) { doubt = false; resent = false; sequence++; continue; }
        lost = true;
        return;
      }
    }
    let loop: Promise<void> | undefined;
    return {
      lost: () => lost,
      async start(): Promise<boolean> {
        for (let tries = 0; tries < 3 && !lost && !o.signal?.aborted; tries++) {
          await beat();
          if (sequence > 1) break;
          if (!lost) await sleep(500, o.signal);
        }
        if (lost || sequence === 1) return false;
        loop = (async () => {
          while (!stop.signal.aborted && !lost) {
            await sleep(doubt ? RETRY_MS : HEARTBEAT_MS, stop.signal);
            if (!stop.signal.aborted) await beat();
          }
        })().catch(() => { lost = true; });
        return true;
      },
      async stop() { stop.abort(); await loop; },
      /** After `stop`: this computer gives the assignment back. The answer's status; undefined: none came. */
      async end(): Promise<number | undefined> {
        const r = await attempt("POST", "/reports", { ...await signed("report", connectionId, [assignmentId, sequence, "end"]),
          assignmentId, sequence, event: "end" }, REPORT_LIMIT_MS);
        return r?.status;
      },
    };
  }

  async function readback(effect: BegunEffect) {
    const r = await attempt("GET", `/effects/${effect.effectId}`);
    if (r?.status !== 200) return undefined;
    return matching(r.body, effect);
  }
  function matching(body: unknown, effect: BegunEffect) {
    const b = readbackSchema.safeParse(body);
    return b.success && b.data.effectId === effect.effectId && b.data.effectHash === effect.effectHash &&
      b.data.assignmentId === effect.assignmentId && b.data.computerId === me.computerId ? b.data : undefined;
  }

  // Resending is safe (once-only on the server); the command is never involved.
  async function settle(effect: BegunEffect, result: EffectResult): Promise<ExecutorResult> {
    const { effectId } = effect;
    for (let tries = 0; tries < 3; tries++) {
      if (tries) await sleep(1_000 * tries);
      const { outcome, resultHash } = result;
      const sent = await attempt("POST", "/settlements", {
        ...await signed("settle", effect.connectionId, [effect.assignmentId, effectId, effect.effectHash, outcome, resultHash]),
        effectId, outcome, resultHash,
      });
      let seen = sent?.status === 200 ? matching(sent.body, effect) : undefined;
      if (!seen || seen.status === "unknown") seen = await readback(effect);
      if (seen?.status === "abandoned") { journal.close(effectId, "abandoned"); return { status: "abandoned", effectId }; }
      if (seen?.status === "settled") {
        const same = seen.outcome === outcome && seen.resultHash === resultHash;
        journal.close(effectId, same ? "settled" : "conflict");
        return { status: same ? outcome : "unknown", effectId };
      }
    }
    return { status: "unknown", effectId };
  }

  /** The unsettled effects of one run that this computer holds. undefined: no usable answer. */
  async function openEffects(runId: string) {
    const r = await attempt("GET", `/effects?runId=${encodeURIComponent(rowId.parse(runId))}`);
    const list = r?.status === 200 ? z.strictObject({ effects: z.array(readbackSchema) }).safeParse(r.body) : undefined;
    return list?.success ? list.data.effects.filter(e => e.status === "unknown" && e.runId === runId && e.computerId === me.computerId) : undefined;
  }
  /** This computer recorded how the effect ended, but the server does not know it yet. */
  const known = (effectId: string): boolean => journal.open().some(e => e.effectId === effectId && e.result);
  /** The owner's own release of an effect (contract, "Owner abandon"). Never a result. */
  async function release(effect: { effectId: string; effectHash: string }): Promise<boolean> {
    // `recover` reports a known result; released, a success would be lost and run again.
    return known(effect.effectId) ? false : abandon(effect);
  }
  async function abandon(effect: { effectId: string; effectHash: string }): Promise<boolean> {
    const r = await attempt("POST", `/effects/${effect.effectId}/abandon`, { effectHash: effect.effectHash });
    const seen = readbackSchema.safeParse(r?.status === 200 ? r.body : (await attempt("GET", `/effects/${effect.effectId}`))?.body);
    const done = seen.success && seen.data.effectId === effect.effectId && seen.data.status === "abandoned";
    try { if (done && journal.has(effect.effectId)) journal.close(effect.effectId, "abandoned"); } catch { /* the server's answer counts */ }
    return done;
  }

  async function offers(runId: string): Promise<Offer[]> {
    const r = await attempt("GET", `/offers?runId=${encodeURIComponent(rowId.parse(runId))}`);
    if (!r) return [];
    if (r.status === 404) throw new Error(t("Computer execution is not available on this server."));
    const list = r.status === 200 ? z.strictObject({ offers: z.array(offerSchema).max(1_000) }).safeParse(r.body) : undefined;
    if (!list?.success) throw new Error(t("The server's answer could not be read."));
    return list.data.offers.filter(x => x.runId === runId);
  }

  return {
    connectionId,

    /** Finishes the reporting of earlier effects after a restart. Never runs anything. */
    async recover(): Promise<ExecutorResult[]> {
      const out: ExecutorResult[] = [];
      for (const { effectId, effect, result } of journal.open()) {
        if (effect && result) { out.push(await settle(effect, result)); continue; }
        const seen = effect && await readback(effect);
        if (seen?.status === "abandoned") journal.close(effectId, "abandoned");
        out.push({ status: seen?.status === "abandoned" ? "abandoned" : "unknown", effectId });
      }
      return out;
    },

    offers, openEffects, known, release,

    async run(input: Offer): Promise<ExecutorResult> {
      const no = (reason: string): ExecutorResult => ({ status: "not_run", reason });
      let offer = offerSchema.parse(input);
      if (!Object.keys(o.pins).length) return no("no_dispatch_key"); // could never verify: do not take the attempt
      if (o.signal?.aborted) return no("stopped");
      const claimOnce = async (x: Offer) => attempt("POST", "/claims", { runId: x.runId, stepId: x.stepId,
        ...await signed("claim", connectionId, [x.runId, x.stepId, x.attempt, x.sessionId, x.revision]) });
      let claim = await claimOnce(offer);
      // 409 claimed nothing. The session may only have moved on since the offer
      // was read: sign the current values if the same attempt is still offered.
      for (let tries = 0; tries < 2 && claim?.status === 409; tries++) {
        if (o.signal?.aborted) return no("stopped");
        const again = (await offers(offer.runId).catch((): Offer[] => [])).find(x => x.stepId === offer.stepId && x.attempt === offer.attempt);
        if (!again) break;
        offer = again;
        claim = await claimOnce(offer);
      }
      if (!claim) return no("claim_unknown"); // a second claim could only be refused
      const claimed = claim.status === 201 ? z.strictObject({ assignmentId: uuid }).safeParse(claim.body) : undefined;
      if (!claimed?.success) return no("claim_refused");
      const { assignmentId } = claimed.data;

      // Unacknowledged, the assignment lapses and nothing is dispatched to it.
      if (o.signal?.aborted) return no("stopped");
      const beats = heartbeat(assignmentId);
      const carry = async (): Promise<ExecutorResult> => {
        if (!await beats.start()) return no(o.signal?.aborted ? "stopped" : "not_acknowledged");
        const begunWaiting = mono();
        let asked = false, askAt = begunWaiting + 2_000;
        for (;;) {
          if (o.signal?.aborted) return no("stopped");
          if (beats.lost()) return no("lease_lost");
          if (mono() - begunWaiting > (o.waitMs ?? 360_000)) return no("no_grant");
          const proof = await signed("fetch", connectionId, [assignmentId]);
          // The start limit counts from the moment the request was sent. Wall
          // time is a second witness: a monotonic clock may stop in sleep.
          const sent = { mono: mono(), wall: now() };
          const elapsed = () => Math.max(mono() - sent.mono, now() - sent.wall);
          const r = await attempt("GET", `/assignments/${assignmentId}/effect?` + new URLSearchParams({ computerId: proof.computerId,
            keyId: proof.keyId, connectionId, issuedAtMs: String(proof.issuedAtMs), signature: proof.signature }).toString());
          if (r && r.status !== 200 && r.status !== 204) return no("effect_refused");
          if (r?.status !== 200) {
            if (r && o.askGrant && !asked && mono() >= askAt) {
              // An unanswered ask may have reached the phone: never ask twice for it.
              // Ctrl-C does not wait for the answer.
              const waiting = new AbortController();
              try {
                const answer = await Promise.race([o.askGrant(assignmentId).catch(() => "sent" as const),
                  delay(3_600_000, undefined, { ref: false, signal: o.signal ? AbortSignal.any([o.signal, waiting.signal]) : waiting.signal }).then(() => "sent" as const, () => "sent" as const)]);
                if (answer === "stop") return no("unsupported_step"); // nobody can be asked for this step
                asked = answer === "sent";
              } finally { waiting.abort(); }
              askAt = mono() + 5_000;
            }
            await sleep(1_000, o.signal);
            continue;
          }

          const checked = verifyWork(r.body, { actor: me, computerId: me.computerId, assignmentId, offer, pins: o.pins, now: now() });
          if (!checked.ok) return no(checked.reason);
          const { work } = checked, { effectId } = work;
          const limit = Math.min(work.grant.startWithinMs, LEASE_MS);
          const blocked = () => (o.signal?.aborted ? "stopped" : beats.lost() ? "lease_lost"
            : elapsed() >= limit || now() > work.proof.expiresAtMs ? "too_late" : undefined);
          // Only this connection can be given this effect, so what it began itself is in `ran` also without the folder.
          let begun = ran.has(effectId);
          try { begun ||= journal.has(effectId); } catch { return no("journal_unavailable"); }
          if (begun) return { status: "unknown", effectId };
          const early = blocked();
          if (early) return no(early);
          const prepared = o.prepare(work, { startBefore: now() + limit - elapsed(), mayStart: () => !blocked() });
          if (!prepared.ok) return no(prepared.reason);
          const effect: BegunEffect = { effectId, effectHash: work.effectHash, assignmentId, connectionId };
          let first: boolean;
          try { first = journal.begin(effect); } catch { return no("journal_unavailable"); }
          if (!first) return { status: "unknown", effectId };
          ran.add(effectId);
          const late = blocked(); // the disk may have been slow
          if (late) { journal.close(effectId, "not_run"); return no(late); }

          let result: EffectOutcome;
          try { result = await prepared.start(); } catch { result = { outcome: "unknown" }; }
          if (result.outcome === "unknown") return { status: "unknown", effectId };
          try { journal.finish(effectId, result); } catch { /* settle now; after a crash it stays unknown */ }
          return await settle(effect, result);
        }
      };
      let result: ExecutorResult;
      try { result = await carry(); } finally { await beats.stop(); }
      if (result.status !== "not_run") return result;
      // Nothing ran and this connection, the only one that could run it, never will. Without a word the server would
      // hold the step as unknown for ten minutes and block every retry: give it back and release its effect.
      // Certain without the journal, whose folder may be the very reason that nothing ran.
      try { o.onGiveBack?.(); } catch { /* display only */ }
      // Until the end is certain the server may still dispatch, so an empty list proves nothing. One refusal can be a
      // lost database race; the second means that the assignment had ended already.
      let ended = false, refusals = 0;
      for (let tries = 0; tries < 4; tries++) {
        if (tries) await sleep(1_000);
        if (!ended) {
          const status = await beats.end();
          ended = status === 200 || (status === 409 && ++refusals === 2);
        }
        const open = (await openEffects(offer.runId))?.filter(e => e.assignmentId === assignmentId);
        if (!open) continue;
        if (open.length ? (await Promise.all(open.map(abandon))).every(Boolean) : ended) return result;
      }
      return { ...result, stuck: true };
    },
  };
}
