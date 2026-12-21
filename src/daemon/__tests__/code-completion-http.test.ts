import { afterEach, beforeEach, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID, type webcrypto } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codeSession } from "../code-session";
import { apiCompletionRequest, closureDigest, httpCompletionAuthority, type CompletionSigner } from "../code-completion-http";

// BRA-424 KOD-09 CLI end to end: a real codeSession closes durably, then the
// HTTP CompletionAuthority attests, looks up and consumes through the CLI's
// credential-gated client against a local stub of the platform routes. The
// stub verifies ES256 signatures over the platform's canonical statements
// (written out here independently) and keeps one row per account/run/attempt.
// Synthetic keys, tokens and ids only.
const tenantId = "tenant-synthetic";
const account = "user-synthetic";
const token = "synthetic-access-token";
const domain = "braavo.coding-completion";

type Row = { computerId: string; keyId: string; outcome: string; workHash: string; receipt: string; delivered: boolean };

async function keyPair(computerId: string, keyId: string) {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const signer: CompletionSigner = { computerId, keyId, sign: async (s: string) => Buffer.from(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, k.privateKey, new TextEncoder().encode(s))).toString("base64url") };
  return { signer, publicKey: k.publicKey };
}

function stubPlatform(keys: Map<string, { keyId: string; publicKey: webcrypto.CryptoKey }>) {
  const rows = new Map<string, Row>();
  const calls: string[] = [];
  let dropNextAck = false;
  const read = async (req: IncomingMessage) => { let t = ""; for await (const c of req) t += c; return JSON.parse(t); };
  const verify = async (b: { computerId: string; keyId: string; signature: string }, parts: unknown[]) => {
    const k = keys.get(b.computerId);
    if (!k || k.keyId !== b.keyId) return false;
    const input = JSON.stringify([domain, 1, "ES256", ...parts.slice(0, 1), tenantId, account, b.computerId, b.keyId, ...parts.slice(1)]);
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k.publicKey, Buffer.from(b.signature, "base64url"), new TextEncoder().encode(input));
  };
  const identity = (key: string, computerId: string) => {
    const [d, acc, device, run, attempt] = JSON.parse(key);
    return d === "coding-completion.v1" && acc === account && device === computerId ? JSON.stringify([acc, run, attempt]) : null;
  };
  const server = createServer(async (req, res) => {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, body === undefined ? {} : { "Content-Type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.headers.authorization !== "Bearer " + token || req.method !== "POST") return send(401, { error: "auth" });
    const path = req.url?.replace("/api/v1/coding-completions/v1/", "");
    const b = await read(req);
    calls.push(path ?? "");
    // As the platform: strict bodies, lowercase UUID computer, fresh statement (30 s back, 5 s ahead).
    const fields: Record<string, string[]> = { attestations: ["key", "outcome", "workHash"], deliveries: ["key", "receipt"] };
    const expected = [...(fields[path ?? ""] ?? []), "computerId", "keyId", "issuedAtMs", "signature"].sort();
    const id = identity(b.key, b.computerId);
    if (!id || JSON.stringify(Object.keys(b).sort()) !== JSON.stringify(expected) || !/^[0-9a-f-]{36}$/.test(b.computerId) ||
      !(b.issuedAtMs > Date.now() - 30_000 && b.issuedAtMs < Date.now() + 5_000)) return send(409, { error: "refused" });
    if (path === "attestations") {
      if (!(await verify(b, ["attest", b.key, b.outcome, b.workHash, b.issuedAtMs]))) return send(409, { error: "refused" });
      const existing = rows.get(id);
      if (existing && (existing.outcome !== b.outcome || existing.workHash !== b.workHash || existing.computerId !== b.computerId ||
        existing.keyId !== b.keyId)) return send(409, { error: "refused" });
      const row = existing ?? { computerId: b.computerId, keyId: b.keyId, outcome: b.outcome, workHash: b.workHash,
        receipt: randomBytes(24).toString("base64url"), delivered: false };
      rows.set(id, row);
      const open = row.outcome === "completed" && !row.delivered;
      return send(201, { outcome: row.outcome, receipt: open ? { kind: "coding.completed.v1", key: b.key, receipt: row.receipt } : null });
    }
    if (path === "deliveries") {
      if (!(await verify(b, ["deliver", b.key, b.receipt, b.issuedAtMs]))) return send(409, { error: "refused" });
      const row = rows.get(id);
      if (!row || row.delivered || row.receipt !== b.receipt || row.computerId !== b.computerId) return send(409, { error: "refused" });
      row.delivered = true;
      if (dropNextAck) { dropNextAck = false; res.destroy(); return; }
      return send(200, { kind: "coding.delivered.v1", key: b.key, receipt: b.receipt });
    }
    return send(404);
  });
  return { server, rows, calls, dropAck: () => { dropNextAck = true; } };
}

const dirs: string[] = [];
let stub: ReturnType<typeof stubPlatform>;
let server: Server;
let base: string;
let pc1: Awaited<ReturnType<typeof keyPair>>;
let pc2: Awaited<ReturnType<typeof keyPair>>;
const on = { BRAAVO_CODING_COMPLETION: "1" };

beforeEach(async () => {
  pc1 = await keyPair(randomUUID(), "k1");
  pc2 = await keyPair(randomUUID(), "k2");
  stub = stubPlatform(new Map([[pc1.signer.computerId, { keyId: "k1", publicKey: pc1.publicKey }],
    [pc2.signer.computerId, { keyId: "k2", publicKey: pc2.publicKey }]]));
  server = stub.server.listen(0, "127.0.0.1");
  await new Promise(r => server.once("listening", r));
  base = mkdtempSync(join(tmpdir(), "completion-http-"));
  dirs.push(base);
  mkdirSync(join(base, "project"));
});
afterEach(async () => {
  await new Promise(r => server.close(r));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function client(signer: CompletionSigner, id = "local", env: NodeJS.ProcessEnv = on) {
  const cfg = { apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`, token };
  const folder = join(base, "sessions");
  return httpCompletionAuthority({ tenantId, account, run: "run_1", attempt: "att-1", signer, env,
    workHash: () => closureDigest(folder, id), request: apiCompletionRequest(cfg, undefined) });
}
const session = (authority: ReturnType<typeof client>, id = "local", resume = false) =>
  codeSession(join(base, "sessions"), join(base, "project"), id, "private task", "model", resume, authority);

it("is off unless BRAAVO_CODING_COMPLETION is exactly 1", () => {
  expect(client(pc1.signer, "local", {})).toBeUndefined();
  expect(client(pc1.signer, "local", { BRAAVO_CODING_COMPLETION: "true" })).toBeUndefined();
  expect(client(pc1.signer)).toBeDefined();
});

it("attests after durable closure, then delivers once; a replay and a second device get unknown", async () => {
  const authority = client(pc1.signer);
  const s = session(authority);
  s.turn();
  expect(s.finish(false)).toBeUndefined();
  expect(stub.calls).toEqual([]);
  const resumed = session(authority, "local", true);
  expect(await resumed.finish(true)).toBe("delivered");
  expect(stub.calls).toEqual(["attestations", "deliveries"]);
  const [row] = [...stub.rows.values()];
  expect(row).toMatchObject({ outcome: "completed", delivered: true, computerId: pc1.signer.computerId, workHash: closureDigest(join(base, "sessions"), "local") });

  const { notifyCompletion, completionKey } = await import("../code-completion");
  const again = client(pc1.signer)!;
  expect(await notifyCompletion(again, completionKey(again))).toBe("unknown");
  const other = client(pc2.signer)!;
  expect(await notifyCompletion(other, completionKey(other))).toBe("unknown");
  expect(stub.rows.size).toBe(1); // one row per account/run/attempt, whatever the device
  expect([...stub.rows.values()].filter(r => r.delivered)).toHaveLength(1);
});

it("a lost delivery reply is unknown and is never acknowledged twice", async () => {
  const authority = client(pc1.signer);
  stub.dropAck();
  expect(await session(authority).finish(true)).toBe("unknown");
  expect([...stub.rows.values()][0].delivered).toBe(true);
  const { notifyCompletion, completionKey } = await import("../code-completion");
  expect(await notifyCompletion(authority!, completionKey(authority!))).toBe("unknown");
  expect(stub.calls.filter(c => c === "deliveries")).toHaveLength(1);
});

it("a signature from a key the platform does not hold is refused", async () => {
  const stranger = await keyPair(pc1.signer.computerId, "k1");
  expect(await session(client(stranger.signer)).finish(true)).toBe("unknown");
  expect(stub.rows.size).toBe(0);
  expect(stub.calls).toEqual(["attestations"]);
});

it("a different closure for an attempt already attested is refused, never answered from the first one", async () => {
  stub.dropAck();
  expect(await session(client(pc1.signer, "one"), "one").finish(true)).toBe("unknown"); // stamped, reply lost
  stub.rows.forEach(r => { r.delivered = false; }); // as if that delivery had never landed
  // Same account/run/attempt and device, another local session: another closure hash.
  expect(await session(client(pc1.signer, "two"), "two").finish(true)).toBe("unknown");
  expect(stub.calls).toEqual(["attestations", "deliveries", "attestations"]);
});

it("refuses computer ids the platform cannot take and stale statements", async () => {
  expect(client({ ...pc1.signer, computerId: pc1.signer.computerId.toUpperCase() })).toBeUndefined();
  const late = httpCompletionAuthority({ tenantId, account, run: "run_1", attempt: "att-1", signer: pc1.signer, env: on,
    workHash: () => closureDigest(join(base, "sessions"), "local"), now: () => Date.now() - 60_000,
    request: apiCompletionRequest({ apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`, token }) });
  expect(await session(late).finish(true)).toBe("unknown");
  expect(stub.rows.size).toBe(0);
});
