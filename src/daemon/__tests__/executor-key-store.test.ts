import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memorySecrets } from "../../test-support/memory-secrets";
import { setSecretBackend, type SecretBackend } from "../../forge/secret-store";
import { apiExecutorRequest, computerIdFor, executorEnabled, executorKeyStore } from "../executor-key-store";
import { executorStub, keyPair, tenantId, token, userId, type ExecutorStub } from "./executor-stub";

const actor = { tenantId, userId };
let stub: ExecutorStub;
let values: Map<string, string>;
let backend: SecretBackend;
beforeEach(async () => {
  stub = await executorStub();
  values = new Map();
  backend = { get: (a, b) => values.get(a + "|" + b) ?? null, set: (a, b, v) => { values.set(a + "|" + b, v); }, delete: (a, b) => values.delete(a + "|" + b) };
});
afterEach(() => stub.close());
const store = (over: Partial<Parameters<typeof executorKeyStore>[0]> = {}) =>
  executorKeyStore({ apiUrl: stub.url, actor, request: apiExecutorRequest({ apiUrl: stub.url, token }), backend, ...over });
const live = () => [...stub.computers.values()].filter(c => !c.revoked).length;

describe("executor key store", () => {
  it("is on only for the literal 1", () => {
    expect([undefined, "true", "0", "1 "].map(v => executorEnabled({ BRAAVO_EXECUTOR: v }))).toEqual([false, false, false, false]);
    expect(executorEnabled({ BRAAVO_EXECUTOR: "1" })).toBe(true);
  });

  it("derives the contract's version 8 computer id", () => {
    const id = computerIdFor(actor, keyPair().raw);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("enrolls once with proof of possession and reopens the same identity", async () => {
    expect(store().open()).toBeUndefined();
    const a = await store().enroll();
    const b = await store().enroll();
    expect(b.computerId).toBe(a.computerId);
    expect(store().open()!.keyId).toBe(a.keyId);
    expect(stub.calls).toEqual(["enroll"]);
    expect(Object.keys(a).sort()).toEqual(["computerId", "keyId", "publicKey", "sign", "tenantId", "userId"]); // no private key material
  });

  it("refuses without a safe store and sends nothing", async () => {
    const broken: SecretBackend = { get: () => { throw new Error("no secret service"); }, set: () => { throw new Error("no"); }, delete: () => false };
    await expect(store({ backend: broken }).enroll()).rejects.toThrow(/No safe credential store/);
    // a store that silently keeps nothing is not a store
    await expect(store({ backend: { ...backend, set: () => undefined } }).enroll()).rejects.toThrow(/did not keep/);
    expect(stub.calls).toEqual([]);
  });

  it("uses the shared credential store by default", async () => {
    setSecretBackend(memorySecrets().backend);
    const s = store({ backend: undefined });
    await s.enroll();
    expect(s.open()).toBeDefined();
  });

  it("never treats an unconfirmed enrollment as enrolled, and replaces its key after a lost reply", async () => {
    stub.fault.enroll = ["after"];
    await expect(store().enroll()).rejects.toThrow();
    expect(store().open()).toBeUndefined();
    const [first] = stub.computers.keys();
    const again = await store().enroll();
    expect(again.computerId).not.toBe(first);
    expect(stub.computers.get(first)!.revoked).toBe(true);
    expect(live()).toBe(1);
  });

  it("does not replace the key while the revocation of the unconfirmed one is unanswered", async () => {
    stub.fault.enroll = ["after"];
    await expect(store().enroll()).rejects.toThrow();
    const before = [...values.values()];
    stub.fault.revoke = ["500"];
    await expect(store().enroll()).rejects.toThrow(/did not confirm/);
    expect([...values.values()]).toEqual(before);
  });

  it("drops the key after a definite refusal", async () => {
    const wrong = { tenantId, userId: "someone-else" }; // the server derives the id from the token's user
    await expect(store({ actor: wrong }).enroll()).rejects.toThrow(/refused to enroll/);
    expect(values.size).toBe(0);
  });

  it("refuses a stored key that was changed, moved to another account or paired with another key", async () => {
    await store().enroll();
    const [[name, text]] = values;
    const r = JSON.parse(text);
    const swapped = keyPair().raw;
    for (const change of [{ publicKey: swapped, computerId: computerIdFor(actor, swapped) }, { userId: "other" }, { apiUrl: "https://other.example" }, { publicKey: keyPair().raw }, { computerId: "11111111-1111-8111-8111-111111111111" }, { extra: 1 }]) {
      values.set(name, JSON.stringify({ ...r, ...change }));
      expect(() => store().open()).toThrow(/not valid for this account/);
    }
    values.set(name, text);
    expect(store({ actor: { tenantId, userId: "other" } }).open()).toBeUndefined();
    expect(store({ apiUrl: "https://other.example/api/v1" }).open()).toBeUndefined();
  });

  it("does not say that nothing happened when the store fails after the server acted", async () => {
    let sets = 0;
    const once: SecretBackend = { ...backend, set: (...a) => { if (++sets > 1) throw new Error("locked"); return backend.set(...a); } };
    await expect(store({ backend: once }).enroll()).rejects.toThrow(/result is unknown/);
    expect(live()).toBe(1);
    expect(store().open()).toBeUndefined();
    await store().enroll(); // revokes the unconfirmed one
    expect(live()).toBe(1);
    await expect(store({ backend: { ...backend, delete: () => { throw new Error("locked"); } } }).revoke()).rejects.toThrow(/could not be removed/);
    expect(live()).toBe(0);
    expect(await store().revoke()).toBe(true);
    expect(values.size).toBe(0);
  });

  it("removes the local key only after the server confirmed the revocation", async () => {
    await store().enroll();
    stub.fault.revoke = ["500"];
    await expect(store().revoke()).rejects.toThrow(/did not confirm/);
    expect(store().open()).toBeDefined();
    expect(await store().revoke()).toBe(true);
    expect(values.size).toBe(0);
    expect(live()).toBe(0);
    expect(await store().revoke()).toBe(false);
  });
});
