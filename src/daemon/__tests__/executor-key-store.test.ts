import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memorySecrets } from "../../test-support/memory-secrets";
import { setSecretBackend, type SecretBackend } from "../../forge/secret-store";
import { executorCommand } from "../executor-command";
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

describe("app name and code at enrollment (EK1-06)", () => {
  beforeEach(() => { stub.codeRequired = true; });
  afterEach(() => vi.unstubAllEnvs());
  const record = () => JSON.parse([...values.values()][0]);
  const right = () => [...stub.codes.values()].at(-1)!.code;
  const wrong = () => right().replace(/^./, c => c === "9" ? "1" : "9");
  const command = (over: Partial<Parameters<typeof executorCommand>[0]> = {}) => {
    const lines: string[] = [];
    return { lines, done: executorCommand({ cfg: { apiUrl: stub.url, token }, configDir: "/nonexistent", args: ["enroll"], yes: true,
      print: l => lines.push(l), env: { BRAAVO_EXECUTOR: "1" }, backend, ...over }) };
  };

  it("names the app, signed as the last field, only with the switch on", async () => {
    stub.codeRequired = false;
    await store().enroll();
    expect(Object.keys(stub.enrollments[0])).toEqual(["computerId", "keyId", "publicKey", "issuedAtMs", "signature"]);
    await store().revoke();
    vi.stubEnv("BRAAVO_CALLER_IDENTITY", "1");
    await store().enroll(); // the stand-in server verifies the signature with the field
    expect(stub.enrollments[1].app).toBe("cli");
    expect(live()).toBe(1);
  });

  it.each(["0", "1"])("asks in the terminal and enrolls the same key, switch %s", async on => {
    vi.stubEnv("BRAAVO_CALLER_IDENTITY", on);
    let clock = Date.now();
    const questions: string[] = [];
    const answers = [() => "12", wrong, () => ` ${right().slice(0, 4)} ${right().slice(4)} `];
    const me = await store({ now: () => ++clock }).enroll({ ask: async q => { questions.push(q); return answers.shift()!(); } });
    expect(stub.calls).toEqual(["enroll", "code", "enroll", "enroll"]);
    expect(questions).toHaveLength(3);
    expect(questions[2]).toMatch(/not accepted/);
    expect(new Set(stub.enrollments.map(e => e.publicKey + e.keyId)).size).toBe(1);
    expect(new Set(stub.enrollments.map(e => e.issuedAtMs)).size).toBe(3);
    expect(new Set(stub.enrollments.map(e => e.signature)).size).toBe(3);
    expect(store().open()!.computerId).toBe(me.computerId);
    expect(record()).not.toHaveProperty("code");
  });

  it("finishes in a second call with --code and the same key", async () => {
    await expect(command().done).rejects.toThrow(/enroll --yes --code/);
    expect(store().open()).toBeUndefined();
    expect(record().state).toBe("code");
    const { computerId } = record();
    const second = command({ code: right() });
    expect(await second.done).toBe(0);
    expect(second.lines).toEqual([expect.stringContaining(computerId)]);
    expect(second.lines.join()).not.toContain(right());
    expect(stub.calls.filter(c => c !== "me")).toEqual(["enroll", "code", "enroll"]);
    expect(live()).toBe(1);
  });

  it("keeps the key after a wrong code and sends a new code when asked again", async () => {
    await expect(store().enroll()).rejects.toThrow();
    const { publicKey } = record();
    await expect(store().enroll({ code: wrong() })).rejects.toThrow(/not accepted/);
    expect(record()).toMatchObject({ publicKey, state: "code" });
    await store().enroll({ ask: async () => right() });
    expect(stub.enrollments.every(e => e.publicKey === publicKey)).toBe(true);
    expect(stub.calls).not.toContain("revoke");
    expect(stub.calls.filter(c => c === "code")).toHaveLength(2);
  });

  it("stops after three wrong codes, and at once when the person stops", async () => {
    let asked = 0;
    await expect(store().enroll({ ask: async () => { asked++; return wrong(); } })).rejects.toThrow(/not accepted/);
    expect(asked).toBe(3);
    await expect(store().enroll({ ask: async () => "" })).rejects.toThrow(/not enrolled yet/);
    expect(record().state).toBe("code");
  });

  it("closes and replaces a key whose reply was lost, also with a code", async () => {
    await expect(store().enroll()).rejects.toThrow();
    const first = record().computerId;
    stub.fault.enroll = ["after"];
    await expect(store().enroll({ code: right() })).rejects.toThrow();
    expect(record().state).toBe("pending");
    await expect(store().enroll({ code: right() })).rejects.toThrow(/waits for a code/); // changes nothing
    expect(record().computerId).toBe(first);
    await expect(store().enroll()).rejects.toThrow(/not enrolled yet/);
    expect(stub.computers.get(first)!.revoked).toBe(true);
    expect(record().computerId).not.toBe(first);
  });

  it("refuses a code that nothing waits for or that is not 8 digits, before any key", async () => {
    await expect(store().enroll({ code: "1".repeat(8) })).rejects.toThrow(/waits for a code/);
    for (const code of [true, "1".repeat(7), "a".repeat(8)]) expect(await command({ code }).done).toBe(2);
    expect(values.size).toBe(0);
    expect(stub.calls).toEqual([]);
  });

  it("keeps the key when the server sends no code", async () => {
    for (const [status, text] of [[429, /Too many codes/], [409, /did not send a code/]] as const) {
      stub.codeStatus = status;
      await expect(store().enroll()).rejects.toThrow(text);
      expect(record().state).toBe("code");
    }
    expect(new Set(stub.enrollments.map(e => e.publicKey)).size).toBe(1);
  });
});
