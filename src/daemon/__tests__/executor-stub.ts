import { createHash, createPublicKey, generateKeyPairSync, randomInt, randomUUID, sign, verify } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

// Strict local stand-in for the platform's executor routes, written from
// executor-contract.md independently of the client: it checks the token,
// exact body and query fields, freshness and every ES256 statement, and keeps
// the server's once-only rules. Synthetic ids and generated keys only.
export const tenantId = "tenant-synthetic", userId = "user-synthetic", token = "synthetic-access-token";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
// Sorted-key JSON, independent of the client's own function.
const sorted = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x);

export function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  return { privateKey, raw: "04" + Buffer.from(jwk.x!, "base64url").toString("hex") + Buffer.from(jwk.y!, "base64url").toString("hex") };
}
const checkSig = (raw: string, signature: string, fields: unknown[]) => {
  const point = Buffer.from(raw, "hex");
  const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
  return /^[A-Za-z0-9_-]{86}$/.test(signature) && verify("sha256", Buffer.from(JSON.stringify(fields)), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
};
const derivedId = (raw: string) => {
  const h = Buffer.from(sha(JSON.stringify(["braavo.executor", 1, "computer-id", tenantId, userId, raw])), "hex");
  h[6] = (h[6] & 15) | 128; h[8] = (h[8] & 63) | 128;
  const x = h.toString("hex").slice(0, 32);
  return [x.slice(0, 8), x.slice(8, 12), x.slice(12, 16), x.slice(16, 20), x.slice(20)].join("-");
};

export async function executorStub() {
  const platform = keyPair();
  const computers = new Map<string, { keyId: string; publicKey: string; revoked: boolean }>();
  type Assignment = { id: string; computerId: string; connectionId: string; sequence: number; ended: boolean };
  const s = {
    pins: { "kid-1": platform.raw } as Record<string, string>,
    platform, computers,
    calls: [] as string[],
    offer: { runId: "run_1", stepId: "step_1", attempt: "2026-12-22T03:00:00.000Z", sessionId: randomUUID() as string, revision: 7 },
    step: { stepIndex: 0, name: "Deploy", input: { kind: "computer.remote-exec", remote: "ssh", target: "deploy@build.example",
      operations: ["uptime"], command: "ssh deploy@build.example uptime" } as unknown },
    effect: undefined as undefined | { effectId: string; effectHash: string; settled?: { outcome: string; resultHash: string }; abandoned?: boolean },
    assignment: undefined as Assignment | undefined,
    /** Polls answered 204 before the grant counts as consumed. */
    grantAfter: 0,
    startWithinMs: 12_000,
    /** What the offer says about an app's click or text; null for any other step. */
    supervised: null as { app: string; op: string } | null,
    /** Change a work answer after it was signed, or its claims before signing. */
    tamper: undefined as undefined | ((work: any) => unknown),
    claims: undefined as undefined | ((claims: any) => void),
    /** Per operation: lose the request before it counts, or the reply after it counted. */
    fault: {} as Record<string, ("ok" | "before" | "after" | "500" | "409")[]>,
    /** ENROLLMENT_CODE of the platform: a key counts only with the code e-mailed for exactly it. */
    codeRequired: false,
    codes: new Map<string, { code: string; tries: number }>(),
    codeStatus: 202,
    enrollments: [] as any[],
    reportStatus: undefined as number | undefined,
    close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); },
    url: "",
  };
  const fresh = (t: unknown) => typeof t === "number" && t >= Date.now() - 30_000 && t <= Date.now() + 5_000;
  const owned = (b: any, op: string, rest: unknown[]) => {
    const c = computers.get(b.computerId);
    return !!c && !c.revoked && c.keyId === b.keyId && fresh(b.issuedAtMs) && UUID.test(b.connectionId) &&
      checkSig(c.publicKey, b.signature, ["braavo.executor", 1, "ES256", op, tenantId, userId, b.computerId, b.keyId, b.connectionId, ...rest, b.issuedAtMs]);
  };
  const exact = (o: object, keys: string[]) => JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());
  const identity = ["computerId", "keyId", "connectionId", "issuedAtMs", "signature"];
  const facts = () => ({ effectId: s.effect!.effectId, effectHash: s.effect!.effectHash, assignmentId: s.assignment!.id, computerId: s.assignment!.computerId,
    runId: s.offer.runId, stepId: s.offer.stepId, attempt: s.offer.attempt, sessionId: s.offer.sessionId, dispatchedAt: "2026-12-22T03:00:01.000Z" });
  const readback = () => {
    const e = s.effect!;
    if (e.abandoned) return { status: "abandoned", ...facts(), settledAt: "2026-12-22T03:00:03.000Z" };
    return e.settled ? { status: "settled", ...facts(), ...e.settled, settledAt: "2026-12-22T03:00:02.000Z" } : { status: "unknown", ...facts() };
  };
  function work() {
    const issuedAtMs = Date.now();
    const c = { kid: "kid-1", tenantId, userId, ...facts(), stepDigest: sha(sorted(s.step)),
      grantApprovalId: "approval_1", startWithinMs: s.startWithinMs, issuedAtMs, expiresAtMs: issuedAtMs + Math.min(60_000, s.startWithinMs) };
    s.claims?.(c);
    const signature = sign("sha256", Buffer.from(JSON.stringify(["braavo.executor-dispatch", 2, "ES256", c.kid, c.tenantId, c.userId, c.computerId,
      c.assignmentId, c.effectId, c.effectHash, c.runId, c.stepId, c.attempt, c.sessionId, c.stepDigest,
      c.grantApprovalId, c.startWithinMs, c.issuedAtMs, c.expiresAtMs])),
    { key: platform.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    const w = { status: "unknown", ...facts(), step: s.step,
      proof: { version: 2, alg: "ES256", kid: c.kid, stepDigest: c.stepDigest, issuedAtMs: c.issuedAtMs, expiresAtMs: c.expiresAtMs, signature },
      grant: { approvalId: "approval_1", startBy: new Date(Date.now() + s.startWithinMs).toISOString(), startWithinMs: s.startWithinMs } };
    return s.tamper ? s.tamper(structuredClone(w)) : w;
  }

  function handle(op: string, b: any, url: URL): [number, unknown?] {
    const no: [number, unknown] = [409, { error: "refused" }];
    const a = s.assignment;
    switch (op) {
      case "me": return [200, { id: userId, email: "x@example.invalid", tenant: { id: tenantId, name: "T" } }];
      case "enroll": {
        s.enrollments.push(b);
        const { code, app, ...rest } = b;
        if (!exact(rest, ["computerId", "keyId", "publicKey", "issuedAtMs", "signature"]) || !fresh(b.issuedAtMs) || b.computerId !== derivedId(b.publicKey) ||
          (app !== undefined && app !== "cli" && app !== "desktop") ||
          computers.has(b.computerId) || !checkSig(b.publicKey, b.signature, ["braavo.executor", 1, "ES256", "enroll", tenantId, userId,
            b.computerId, b.keyId, b.publicKey, b.issuedAtMs, ...(app === undefined ? [] : [app])])) return no;
        if (s.codeRequired) {
          if (code === undefined) return [409, { error: "code_required" }];
          const sent = s.codes.get(b.publicKey);
          if (!sent || sent.tries++ >= 5 || sent.code !== code) return [409, { error: "code_invalid" }];
        } else if (code !== undefined) return no;
        computers.set(b.computerId, { keyId: b.keyId, publicKey: b.publicKey, revoked: false });
        return [201, { computerId: b.computerId, keyId: b.keyId }];
      }
      case "code": {
        if (!s.codeRequired) return [404];
        if (!exact(b, ["computerId", "publicKey"]) || b.computerId !== derivedId(b.publicKey)) return no;
        if (s.codeStatus !== 202) return [s.codeStatus, { error: "refused" }];
        s.codes.set(b.publicKey, { code: String(randomInt(1e7, 1e8)), tries: 0 });
        return [202, { expiresInSeconds: 600 }];
      }
      case "revoke": {
        const c = computers.get(url.pathname.split("/").at(-1)!);
        if (!c || c.revoked) return no;
        c.revoked = true;
        return [200, { status: "revoked" }];
      }
      case "offers": return [200, { offers: a || url.searchParams.get("runId") !== s.offer.runId ? [] : [{ ...s.offer, about: { task: "Release", step: "Deploy", effect: s.supervised } }] }];
      case "claim": {
        const f = s.offer;
        if (a || !exact(b, ["runId", "stepId", ...identity]) || b.runId !== f.runId || b.stepId !== f.stepId ||
          !owned(b, "claim", [f.runId, f.stepId, f.attempt, f.sessionId, f.revision])) return no;
        s.assignment = { id: randomUUID(), computerId: b.computerId, connectionId: b.connectionId, sequence: 0, ended: false };
        return [201, { assignmentId: s.assignment.id }];
      }
      case "report": {
        if (s.reportStatus) return [s.reportStatus, { error: "refused" }];
        if (!a || a.ended || !exact(b, ["assignmentId", "sequence", "event", ...identity]) || b.assignmentId !== a.id || b.connectionId !== a.connectionId ||
          !["running", "end"].includes(b.event) || (b.event === "end" ? !(b.sequence >= 1) : b.sequence !== a.sequence + 1) || !owned(b, "report", [b.assignmentId, b.sequence, b.event])) return no;
        // As on the server: an end counts with any sequence, so a lost heartbeat answer cannot block it.
        if (b.event === "end") { a.ended = true; return [200, { ok: true }]; }
        a.sequence++;
        s.effect ??= { effectId: randomUUID(), effectHash: sha("opaque-" + randomUUID()) };
        return [200, { ok: true }];
      }
      case "effect": {
        const q = Object.fromEntries(url.searchParams);
        if (!UUID.test(q.computerId ?? "")) return no;
        if (!a || a.ended || !s.effect || s.effect.settled || [...url.searchParams].length !== 5 || !exact(q, identity) || !/^[1-9][0-9]{0,15}$/.test(q.issuedAtMs) ||
          q.connectionId !== a.connectionId || !owned({ ...q, issuedAtMs: Number(q.issuedAtMs) }, "fetch", [a.id])) return [204];
        if (s.grantAfter-- > 0) return [204];
        return [200, work()];
      }
      case "settle": {
        const e = s.effect;
        if (!a || !e || e.settled || e.abandoned || !exact(b, ["effectId", "outcome", "resultHash", ...identity]) || b.effectId !== e.effectId ||
          b.connectionId !== a.connectionId || !["succeeded", "failed"].includes(b.outcome) || !/^[0-9a-f]{64}$/.test(b.resultHash) ||
          !owned(b, "settle", [a.id, e.effectId, e.effectHash, b.outcome, b.resultHash])) return no;
        e.settled = { outcome: b.outcome, resultHash: b.resultHash };
        a.ended = true;
        return [200, readback()];
      }
      case "open": return [200, { effects: s.effect && !s.effect.settled && !s.effect.abandoned && url.searchParams.get("runId") === s.offer.runId ? [readback()] : [] }];
      case "abandon": {
        const e = s.effect;
        if (!e || !a?.ended || e.settled || e.abandoned || !exact(b, ["effectHash"]) || b.effectHash !== e.effectHash || !url.pathname.includes(e.effectId)) return no;
        e.abandoned = true;
        return [200, readback()];
      }
      case "readback": return s.effect && url.pathname.endsWith(s.effect.effectId) ? [200, readback()] : [404];
      default: return [404];
    }
  }
  const server = createServer(async (req: IncomingMessage, res) => {
    let text = "";
    for await (const c of req) text += c;
    const url = new URL(req.url!, "http://stub");
    const path = req.method + " " + url.pathname.replace("/api/v1/", "").replace("executor/v1/", "");
    const op = path === "GET users/me" ? "me" : path === "POST enroll" ? "enroll" : path === "POST enroll/code" ? "code" : path.startsWith("DELETE computers/") ? "revoke" : path === "GET offers" ? "offers"
      : path === "POST claims" ? "claim" : path === "POST reports" ? "report" : /^GET assignments\/[^/]+\/effect$/.test(path) ? "effect"
      : path === "POST settlements" ? "settle" : path === "GET effects" ? "open" : /^POST effects\/[^/]+\/abandon$/.test(path) ? "abandon"
      : path.startsWith("GET effects/") ? "readback" : "none";
    s.calls.push(op);
    if (req.headers.authorization !== "Bearer " + token) { res.writeHead(401).end("{}"); return; }
    const fault = s.fault[op]?.shift();
    if (fault === "before") { res.destroy(); return; }
    if (fault === "500" || fault === "409") { res.writeHead(Number(fault)).end("{}"); return; }
    const [status, body] = handle(op, text ? JSON.parse(text) : {}, url);
    if (fault === "after") { res.destroy(); return; }
    res.writeHead(status, { "Content-Type": "application/json" }).end(body === undefined ? undefined : JSON.stringify(body));
  }).listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  s.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  return s;
}
export type ExecutorStub = Awaited<ReturnType<typeof executorStub>>;
