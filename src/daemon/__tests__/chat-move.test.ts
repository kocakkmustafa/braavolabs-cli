/** The chats of one computer in a file, and added on another. Invented data, two made-up profiles. */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkMove, exportChats, importChats, keyMask, type ChatMoveError } from "../chat-move";
import { secretsIn } from "../chat-move-cli";
import { ChatService } from "../chat";
import { RelayChat } from "../relay-chat";
import { DaemonStore, MIGRATIONS } from "../store";

const folders: string[] = [];
afterEach(() => { for (const d of folders.splice(0)) rmSync(d, { recursive: true, force: true }); });
/** An empty profile. */
const profile = () => { const dir = mkdtempSync(join(tmpdir(), "braavo-move-")); folders.push(dir); return { dir, db: join(dir, "braavo.db"), file: join(dir, "chats.jsonl") }; };
const use = <T>(db: string, work: (store: DaemonStore) => T): T => { const store = new DaemonStore(db); try { return work(store); } finally { store.close(); } };
const problem = (work: () => unknown) => { try { work(); } catch (error) { return (error as ChatMoveError).problem; } return "none"; };
const add = (db: string, file: string) => importChats(db, file, checkMove(db, file), () => false);
/** Everything a person sees of the chats, in the order they see it. */
const seen = (db: string) => use(db, s => s.listConversations(200).map(c => ({
  id: c.id, title: c.title, provider: c.provider, model: c.model, effort: c.effort, source: c.source, external: c.external_id, from: c.created_at, to: c.updated_at,
  summary: c.summary, upto: c.summary_upto, messages: s.messages(c.id).map(m => ({ ...m })),
})));

const AT = "2026-11-02T10:00:00.000Z";
/** Three chats with everything a chat can have; the lines \u2028 and \r are line ends elsewhere, and two messages share one moment. */
const fill = (db: string) => use(db, s => {
  const plain = s.createConversation({ title: "Çay \u2028 \"tarifi\" 🫖", provider: "ANTHROPIC", model: "claude-made-up", effort: "high", createdAt: AT });
  for (const [role, text] of [["user", "first\r\nline\u2029end"], ["assistant", "second"], ["user", ""]] as const) s.addMessage(plain, role, text, { at: AT, stopReason: role === "assistant" ? "end_turn" : undefined });
  const folded = s.createConversation({ title: "long", provider: "OLLAMA", model: "made-up", createdAt: "2026-11-03T10:00:00.000Z" });
  const upto = s.addMessage(folded, "user", "old", { at: "2026-11-03T10:00:00.000Z" });
  s.addMessage(folded, "assistant", "new", { at: "2026-11-03T10:01:00.000Z", stopReason: "max_tokens" });
  s.setConversationSummary(folded, "what was said", upto);
  const brought = s.createConversation({ title: "from the desktop", source: "desktop", externalId: "d-1", createdAt: "2026-11-04T10:00:00.000Z" });
  return { plain, folded, brought };
});

describe("moving the chats", () => {
  it("shows the same chats on the new computer", () => {
    const old = profile(), fresh = profile();
    fill(old.db);
    expect(exportChats(old.db, old.file, [])).toEqual({ chats: 3, messages: 5, hidden: 0 });
    const look = checkMove(fresh.db, old.file);
    expect(look).toMatchObject({ chats: 3, here: 0, missing: 3, missingMessages: 5 });
    expect(existsSync(fresh.db)).toBe(false); // looking makes nothing
    expect(add(fresh.db, old.file)).toMatchObject({ missing: 3, missingMessages: 5 });
    expect(seen(fresh.db)).toEqual(seen(old.db));
    expect(seen(fresh.db)).toHaveLength(3);
    expect(use(fresh.db, s => s.searchMessages("second"))).toHaveLength(1);
    if (process.platform !== "win32") for (const f of [old.file, fresh.db]) expect(statSync(f).mode & 0o777).toBe(0o600);
  });

  it("adds nothing a second time and never touches a chat that is there", () => {
    const old = profile(), fresh = profile();
    const { plain } = fill(old.db);
    exportChats(old.db, old.file, []);
    add(fresh.db, old.file);
    // The old computer goes on with one chat and the new one renames it, writes in it, and removes another.
    use(old.db, s => s.addMessage(plain, "user", "only on the old one"));
    use(fresh.db, s => { s.updateConversation(plain, { title: "renamed here" }); s.addMessage(plain, "user", "only on the new one"); });
    const before = seen(fresh.db), later = join(old.dir, "later.jsonl");
    exportChats(old.db, later, []);
    expect(add(fresh.db, later)).toMatchObject({ here: 3, differ: 1, missing: 0 });
    expect(seen(fresh.db)).toEqual(before);
  });

  it("knows a chat that came from the same place under another id", () => {
    const old = profile(), fresh = profile();
    fill(old.db);
    exportChats(old.db, old.file, []);
    const own = use(fresh.db, s => s.createConversation({ title: "brought before", source: "desktop", externalId: "d-1" }));
    expect(add(fresh.db, old.file)).toMatchObject({ here: 1, missing: 2 });
    expect(seen(fresh.db).filter(c => c.external === "d-1").map(c => c.id)).toEqual([own]);
  });

  it("brings an agent's chat as an ordinary one, without its agent, company or snapshots", () => {
    const old = profile(), fresh = profile();
    use(old.db, s => {
      const company = s.createCompany({ name: "Invented Ltd" });
      const agent = s.createAgent({ companyId: company.id, name: "Invented Agent", role: "writer", provider: "OLLAMA", model: "made-up", systemPrompt: "own words of the agent" });
      const id = s.createConversation({ companyId: company.id, agentId: agent.id, title: "with an agent", provider: "OLLAMA", model: "made-up", memorySnapshot: "own memory", skillsSnapshot: "own skills" });
      s.addMessage(id, "user", "hello");
    });
    exportChats(old.db, old.file, []);
    expect(readFileSync(old.file, "utf8")).not.toMatch(/own (memory|skills|words)|Invented|co_|ag_/);
    expect(add(fresh.db, old.file)).toMatchObject({ missing: 1, missingWithAgent: 1 });
    const id = seen(fresh.db)[0]!.id;
    expect(use(fresh.db, s => s.getConversation(id))).toMatchObject({ agent_id: null, company_id: null, memory_snapshot: null, skills_snapshot: null });
  });

  it("does not make the phone go on with a moved chat", () => {
    const old = profile(), fresh = profile();
    use(old.db, s => s.addMessage(s.createConversation({ source: "relay", title: "from the phone" }), "user", "hello"));
    exportChats(old.db, old.file, []);
    add(fresh.db, old.file);
    expect(seen(fresh.db).map(c => [c.title, c.source])).toEqual([["from the phone", null]]);
    use(fresh.db, s => expect((new RelayChat({} as never, s, {} as never) as unknown as { current?: string }).current).toBeUndefined());
  });
});

describe("keys and tokens", () => {
  const made = (...parts: string[]) => parts.join("");
  it("puts no saved key and nothing that looks like one into the file", () => {
    const old = profile(), fresh = profile();
    const saved = "Made+Up.$&.Key(1)";
    const shapes = [made("sk-ant-", "made-up-0123456789"), made("gh", "p_madeupmadeupmadeup0123"), made("AK", "IAMADEUPMADEUP0123"), made("eyJ", "madeupmade.madeupmadeup.madeupmadeup"), made("xo", "xb-madeup-0123456789")];
    const pem = made("-----BEGIN ", "PRIVATE KEY-----\nmadeup\n-----END PRIVATE KEY-----");
    use(old.db, s => {
      const id = s.createConversation({ title: `about ${saved}`, model: "made-up" });
      const upto = s.addMessage(id, "user", `a ${saved} b ${saved} c`);
      s.addMessage(id, "assistant", shapes.join(" and "));
      s.addMessage(id, "user", `${pem}\nDB_PASSWORD="invented words 1"\napi_key: inventedvalue1\nAuthorization: Bearer inventedinvented1\npostgres://me:invented1@host/db`);
      s.setConversationSummary(id, `they said ${saved}`, upto);
    });
    expect(exportChats(old.db, old.file, [saved]).hidden).toBe(4 + shapes.length + 5);
    const text = readFileSync(old.file, "utf8");
    for (const secret of [saved, ...shapes, "madeup\\n", "invented words 1", "inventedvalue1", "inventedinvented1", "invented1@"]) expect(text).not.toContain(secret);
    add(fresh.db, old.file);
    expect(seen(fresh.db)[0]).toMatchObject({ title: "about [redacted]", summary: "they said [redacted]" });
    expect(seen(fresh.db)[0]!.messages.map(m => m.content)).toEqual(["a [redacted] b [redacted] c", shapes.map(() => "[redacted]").join(" and "),
      `[redacted]\nDB_PASSWORD=[redacted]\napi_key: [redacted]\nAuthorization: [redacted]\npostgres://[redacted]@host/db`]);
    expect(seen(old.db)[0]!.title).toBe(`about ${saved}`); // the old computer keeps its own
  });

  it("leaves ordinary words, code and a short saved value alone", () => {
    const { mask, state } = keyMask(["abc", ""]);
    for (const text of ["abc", "commit 0123456789abcdef0123456789abcdef01234567", "id 0b9f3c52-7a1e-4d58-9c26-3f0e8a7b6c5d", "src/daemon/__tests__/ChatMoveOfThisPlace2.ts", "http://localhost:3000", "a secret garden: tea", "https://example.com/a:b@c", "sk-learn"]) expect(mask(text)).toBe(text);
    expect(state.hidden).toBe(0);
  });

  const long = "madeUp_-9".repeat(5);
  it.each([
    ["an address without a user", "redis://:madeuppass1@host/0", "madeuppass1"],
    ["the local service's own access", `braavo-local-${long}`, long],
    ["a private key block", `${made("-----BEGIN ", "PGP PRIVATE KEY BLOCK-----")}\n${long}\n-----END PGP PRIVATE KEY BLOCK-----`, long],
    ["a quote inside the value", '{"password":"abc\\"madeup def","b":1}', "def"],
    ["JSON inside a text", '{"text":"{\\"api_key\\":\\"madeup key 123\\"}"}', "123"],
    ["JSON inside JSON inside a text", '\\\\\\"secret\\\\\\":\\\\\\"made up 123\\\\\\"', "123"],
    ["a dollar sign at the start", "password=$ecret!madeup26", "ecret"],
    ["a short value", "password: madeup", "madeup"],
    ["another language", "şifre: madeup1", "madeup1"],
    ["a sign-in line", "Authorization: Basic bWFkZTp1cA==", "bWFk"],
    ["a long run without a name", `it is ${long}`, long],
    ["a saved key in an address", "https://x/?k=made%2Bup%2Fkey", "made%2Bup"],
  ])("replaces %s", (_, text, secret) => {
    const { mask, state } = keyMask(["made+up/key"]);
    expect(mask(text)).not.toContain(secret);
    expect(mask(text)).toContain("[redacted]");
    expect(state.hidden).toBe(2); // once for each of the two
  });

  it("replaces what a title or a summary was cut in", async () => {
    const old = profile(), key = "q7Zp2LmX9vRt4KcW8sNd1HyB6fGj3TuA", pass = "madeuppassword1";
    const store = new DaemonStore(old.db);
    const chat = new ChatService(store, { keyProviders: () => [], getKey: () => undefined, fetchImpl: async () => { throw new Error("offline"); } } as never);
    const say = async (text: string) => { const c = chat.create({ provider: "OLLAMA", model: "made-up" }); await chat.send(c.id, text, () => {}); return c.id; };
    await say(`Here is my other key, is it fine: ${key} thanks`);
    await say(`The address of the made-up base  is postgres://me:${pass}@host/db`);
    await say(`The value for the made-up machine at home is ${long} and so on`); // too short in the title to be seen as a key
    await say(`Nothing to hide in these words, which go on for a while longer than a title`);
    const titles = store.listConversations(9).map(c => c.title);
    expect(titles.some(t => t.endsWith(key.slice(0, 26)))).toBe(true); // the database holds it cut
    const renamed = store.createConversation({ title: `mine ${key.slice(0, 9)}` }); // no message begins with it
    store.addMessage(renamed, "user", "hello");
    const folded = store.createConversation({ title: "folded" });
    store.setConversationSummary(folded, `and then ${key.slice(0, 12)}`, store.addMessage(folded, "user", "hello"));
    store.createConversation({ title: `go to postgres://me:${pass.slice(0, 7)}` });
    store.createConversation({ title: "use sk-mad" });
    store.close();
    exportChats(old.db, old.file, [key]);
    const text = readFileSync(old.file, "utf8");
    for (const part of [key.slice(0, 6), pass.slice(0, 5), "sk-mad", "madeUp_"]) expect(text).not.toContain(part);
    expect(text).toContain("Nothing to hide in these words, which go on for a while long");
    expect(text).toContain('"title":"mine [redacted]"');
  });

  it("counts only places that are in the file", () => {
    const old = profile(), key = "madeUpKeyWithoutAnyShape";
    use(old.db, s => { const id = s.createConversation({ title: "t", model: `m-${key}`, source: "desktop", externalId: key }); s.addMessage(id, "user", "password: [redacted] and [redacted]"); });
    expect(exportChats(old.db, old.file, [key]).hidden).toBe(0);
    expect(readFileSync(old.file, "utf8")).not.toContain(key);
  });

  it("reads a large text in good time", () => {
    const { mask } = keyMask([long]);
    for (const unit of ["the quick tea ", "aGVsbG8td29ybGQ_", "-eyJ", made("-----BEGIN ", "A PRIVATE KEY"), "token_token-", "a://b:", 'password="', "x|", "curl "]) {
      const from = Date.now();
      mask(unit.repeat(Math.ceil(100_000 / unit.length)));
      expect(Date.now() - from, unit).toBeLessThan(5_000);
    }
  }, 60_000);

  it("knows the tokens inside a saved sign-in, not its name", () => {
    expect(secretsIn(JSON.stringify({ access: "made-up-a", refresh: "made-up-r", login: "invented-person" })).slice(1)).toEqual(["made-up-a", "made-up-r"]);
    expect(secretsIn("made-up-key")).toEqual(["made-up-key"]);
    expect(secretsIn("12345678")).toEqual(["12345678"]);
    expect(secretsIn("null")).toEqual(["null"]);
    expect(secretsIn(undefined)).toEqual([]);
  });
});

describe("what is refused", () => {
  /** A file whose end fits its lines. */
  const sealed = (records: unknown[], chats: number, messages: number) => {
    const body = records.map(r => `${JSON.stringify(r)}\n`).join("");
    return `${body}${JSON.stringify({ end: { chats, messages, sha256: createHash("sha256").update(body).digest("hex") } })}\n`;
  };
  const head = { format: "braavo-chats", version: 1, createdAt: AT };
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const chat = (n: number, more = {}) => ({ chat: { id: `cv_${id(n)}`, title: "t", provider: null, model: null, effort: null, source: null, externalId: null, createdAt: AT, updatedAt: AT, summary: null, summaryUpto: null, agent: false, ...more } });
  const message = (n: number, more = {}) => ({ message: { id: `ms_${id(n)}`, role: "user", content: "c", at: AT, stopReason: null, ...more } });

  it("never writes over a file, and writes none when there is no chat", () => {
    const old = profile();
    expect(exportChats(old.db, old.file, [])).toEqual({ chats: 0, messages: 0, hidden: 0 });
    expect(existsSync(old.db)).toBe(false);
    use(old.db, () => {});
    exportChats(old.db, old.file, []);
    expect(existsSync(old.file)).toBe(false);
    fill(old.db);
    writeFileSync(old.file, "mine");
    expect(problem(() => exportChats(old.db, old.file, []))).toBe("exists");
    expect(readFileSync(old.file, "utf8")).toBe("mine");
  });

  it("leaves no file behind that could not be read back", () => {
    const old = profile();
    fill(old.db);
    use(old.db, s => s.db.exec("UPDATE message SET role = 'other' WHERE content = 'new'"));
    expect(problem(() => exportChats(old.db, old.file, []))).toBe("damaged");
    expect(existsSync(old.file)).toBe(false);
  });

  it("refuses a file that was cut off at any line, changed or added to", () => {
    const old = profile(), fresh = profile();
    fill(old.db);
    exportChats(old.db, old.file, []);
    const whole = readFileSync(old.file, "utf8"), lines = whole.split("\n").slice(0, -1);
    const broken = [...lines.map((_, i) => lines.slice(0, i).map(l => `${l}\n`).join("")), whole.slice(0, -1), whole.replace("second", "secont"), `${whole}{}\n`, `${whole}x`, `${whole}${lines.at(-1)}\n`, `${whole}${lines[1]}\n`, "[]\n", "null\n", "{}\n"];
    for (const text of broken) { writeFileSync(old.file, text); expect(problem(() => checkMove(fresh.db, old.file)), text.slice(-80)).toBe("damaged"); }
    writeFileSync(old.file, Buffer.from([0xff, 0x0a]));
    expect(problem(() => checkMove(fresh.db, old.file))).toBe("damaged");
    expect(problem(() => checkMove(fresh.db, old.dir))).not.toBe("none");
    expect(problem(() => checkMove(fresh.db, join(old.dir, "none")))).toBe("no-file");
  });

  it("refuses records that do not fit, also when the end does", () => {
    const at = profile();
    use(at.db, s => { s.db.exec(`INSERT INTO conversation(id, created_at, updated_at) VALUES ('cv_${id(9)}', '${AT}', '${AT}'); INSERT INTO message(id, conversation_id, role, content, at) VALUES ('ms_${id(9)}', 'cv_${id(9)}', 'user', 'mine', '${AT}')`); });
    const check = (records: unknown[], chats: number, messages: number) => { writeFileSync(at.file, sealed(records, chats, messages)); return problem(() => checkMove(at.db, at.file)); };
    expect(check([head, chat(1), message(1)], 1, 1)).toBe("none");
    expect(check([{ ...head, version: 2 }, { later: true }], 0, 0)).toBe("newer");
    const bad: Array<[unknown[], number, number]> = [
      [[head, chat(1), chat(1)], 2, 0], [[head, chat(1), message(1), chat(2), message(1)], 2, 2], [[head, message(1)], 0, 1], [[head, chat(1)], 2, 0], [[head, chat(1), { other: 1 }], 1, 0],
      [[head, chat(1, { source: "desktop", externalId: "x" }), chat(2, { source: "desktop", externalId: "x" })], 2, 0], [[head, chat(1, { source: "relay" })], 1, 0],
      [[head, chat(1, { id: "cv_1" })], 1, 0], [[head, chat(1, { createdAt: "2026" })], 1, 0], [[head, chat(1, { title: 1 })], 1, 0], [[head, chat(1, { agent: "co_1" })], 1, 0],
      [[head, chat(1, { summary: "s", summaryUpto: `ms_${id(2)}` }), message(1)], 1, 1], [[head, chat(1), message(1, { role: "system" })], 1, 1], [[head, chat(1), message(1, { content: null })], 1, 1],
      [[head, chat(1), message(9)], 1, 1], // a message of a chat that is here
    ];
    for (const [records, chats, messages] of bad) expect(check(records, chats, messages), JSON.stringify(records.slice(1))).toBe("damaged");
  });

  it("leaves a provider or effort it does not know empty", () => {
    const at = profile();
    writeFileSync(at.file, sealed([head, chat(1, { provider: "OTHER", effort: "extreme", model: "m" })], 1, 0));
    add(at.db, at.file);
    expect(seen(at.db)[0]).toMatchObject({ provider: null, effort: null, model: "m" });
  });

  it("adds all or nothing: another file than the one looked at, or a daemon that starts meanwhile", () => {
    const old = profile(), fresh = profile();
    fill(old.db);
    exportChats(old.db, old.file, []);
    const looked = checkMove(fresh.db, old.file);
    const starts = [false, true];
    expect(problem(() => importChats(fresh.db, old.file, looked, () => true))).toBe("running");
    expect(existsSync(fresh.db)).toBe(false);
    expect(problem(() => importChats(fresh.db, old.file, looked, () => starts.shift()!))).toBe("running");
    writeFileSync(old.file, sealed([head, chat(1), message(1)], 1, 1));
    expect(problem(() => importChats(fresh.db, old.file, looked, () => false))).toBe("damaged");
    expect(seen(fresh.db)).toEqual([]);
  });

  it("does not open a database of another version", () => {
    const old = profile(), other = profile();
    fill(old.db);
    exportChats(old.db, old.file, []);
    use(other.db, s => s.db.exec(`INSERT INTO schema_migrations(version, applied_at) VALUES (${MIGRATIONS.length + 1}, '${AT}')`));
    expect(problem(() => checkMove(other.db, old.file))).toBe("database");
    expect(problem(() => exportChats(other.db, join(other.dir, "x"), []))).toBe("database");
    appendFileSync(other.file, "no database");
    expect(problem(() => checkMove(other.file, old.file))).toBe("database");
  });
});
