// EK1-06: with masking ON a budget is measured on what leaves, and acting on an answer never mixes a mark with code. Synthetic, no network.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StreamEvent } from "../../core/providers";
import { worstCaseTokens } from "../call-holds";
import { reviewChange, runCoder } from "../coder";
import { runGoal } from "../ledger";
import { DEFAULT_MAX_TOKENS, prepareCall } from "../provider";
import { repairProvider } from "../repair-provider";
import { SessionSpend } from "../review-spend";
import { DaemonStore } from "../store";
import { runTask } from "../tasks";

const MODEL = "llama-3.3-70b-versatile";
const target = { provider: "GROQ", model: MODEL };
const keys = { get: () => "sk-test" };
const price = { [`GROQ/${MODEL}`]: { inputPerM: 1, outputPerM: 1 } };
const LONG = `${"very.long.name.of.a.person".padEnd(60, "x")}@${"example-".repeat(6)}company.example.com`;

type Sent = Array<{ role: string; content: string }>;
const sent: Sent[] = [];
const sizeOf = (messages: Sent) => messages.reduce((n, m) => n + Buffer.byteLength(m.content), 0);
/** A provider that never says what it used. */
const answer = (chunk: (messages: Sent) => unknown) => (async (_url: unknown, init: RequestInit) => {
  const { messages } = JSON.parse(String(init.body)) as { messages: Sent };
  sent.push(messages);
  return new Response(`data: ${JSON.stringify(chunk(messages))}\n\ndata: [DONE]\n\n`, { status: 200 });
}) as never;
const text = (content: string) => ({ choices: [{ delta: { content }, finish_reason: "stop" }] });
const prepared = (chunk: (messages: Sent) => unknown) => {
  const call = prepareCall(target, { keys, fetchImpl: answer(chunk) });
  if (!call.ok) throw new Error(call.message);
  return call;
};
const dirs: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), "braavo-mask-")); dirs.push(d); return d; };

beforeEach(() => { sent.length = 0; vi.stubEnv("BRAAVO_MODEL_TEXT_MASKING", "1"); });
afterEach(() => { vi.unstubAllEnvs(); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function company() {
  const store = new DaemonStore(":memory:");
  store.priceOverrides = price;
  const companyId = store.createCompany({ name: "Example" }).id;
  const agent = store.createAgent({ companyId, name: "manager", role: "ceo", provider: "GROQ", model: MODEL }).id;
  return { store, companyId, agent };
}

it("a goal: the unreported call is booked with the size that left", async () => {
  const { store, companyId, agent } = company();
  const goal = store.createGoal({ id: "gl_12345678-1234-4123-8123-123456789abc", companyId, managerAgentId: agent, title: `Write to ${LONG}`, body: LONG });
  await runGoal(store, goal.id, { keys, fetchImpl: answer(() => text("no plan")), runTask: vi.fn() as never });
  const row = store.db.prepare("SELECT input_tokens FROM cost_event ORDER BY rowid LIMIT 1").get() as { input_tokens: number };
  store.close();
  expect(JSON.stringify(sent)).not.toContain(LONG);
  expect(row.input_tokens).toBe(worstCaseTokens(sizeOf(sent[0]!)));
});

it("a task: the goal's budget is asked with the size that left", async () => {
  const { store, companyId, agent } = company();
  const task = store.createTask({ companyId, createdBy: agent, assigneeAgentId: agent, title: `Write to ${LONG}`, body: LONG, origin: "goal" });
  const asked: Array<number | undefined> = [];
  await runTask(store, task.id, { keys, checkGoal: bytes => { asked.push(bytes); }, fetchImpl: answer(() => text("ok")) });
  store.close();
  expect(JSON.stringify(sent)).not.toContain(LONG);
  expect(asked.at(-1)).toBe(sizeOf(sent[0]!));
});

it("a repair round is quoted, and a session's budget held, for what leaves", async () => {
  const request = { messages: [{ role: "user" as const, content: Array(30).fill(LONG).join(" ") }] };
  const repair = repairProvider(target, { keys }, { overrides: price });
  if (!repair.ok) throw new Error(repair.message);
  const quote = repair.spend.quoteMicroUsd!(request)! - DEFAULT_MAX_TOKENS;
  expect(quote).toBeGreaterThan(150);
  expect(quote).toBeLessThan(JSON.stringify(request).length / 4);
  // Room for the masked text, not for the open one.
  const session = async () => {
    const call = { ok: true as const, async *stream(): AsyncIterable<StreamEvent> { yield { type: "done", stopReason: "end_turn" }; } };
    for await (const _ of new SessionSpend(0.0025, price).meter(call, "coder", target, 100).stream(request, new AbortController().signal)) void _;
  };
  await session();
  vi.stubEnv("BRAAVO_MODEL_TEXT_MASKING", "");
  await expect(session()).rejects.toThrow("budget");
});

it("the coder: code that looks like a short mark is written as the model wrote it, and a real mark becomes the value", async () => {
  const root = dir();
  writeFileSync(join(root, "a.ts"), "// ada@x.com\nconst email_1 = 0;\nuse();\n");
  let turn = 0;
  const tool = (name: string, args: object) => ({ choices: [{ delta: { tool_calls: [{ index: 0, id: `c${turn}`, function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] });
  const call = prepared(messages => {
    const mark = /\[EMAIL_[0-9a-f]{8}_1\]/.exec(JSON.stringify(messages))?.[0];
    turn++;
    if (turn === 1) return tool("read_file", { path: "a.ts" });
    if (turn === 2) return tool("edit_file", { path: "a.ts", old_string: "use();", new_string: `use(rows[email_1], "${mark}");` });
    return text("done");
  });
  await runCoder({ root, task: "Call use for the first row", call, checkpointDir: dir(), sessionId: "s" });
  expect(readFileSync(join(root, "a.ts"), "utf8")).toBe('// ada@x.com\nconst email_1 = 0;\nuse(rows[email_1], "ada@x.com");\n');
  expect(JSON.stringify(sent)).not.toContain("ada@x.com");
  expect(sent[1]![0]!.content).toContain("put its mark in quotes in a shell command");
});

it("the reviewer sees every sign of the diff, and no number behind one", async () => {
  const diff = "--- a/x\n+++ b/x\n@@ -1,2 +1,5 @@\n-05321234568\n+12025550199\n++905321234567\n+(415) 555-2671\n+ada@x.com\n+(a) => 1\n same";
  const review = async () => {
    await reviewChange(prepared(() => text('{"verdict":"ok","reason":""}')), "t", { path: "x", diff });
    return sent.at(-1)!.at(-1)!.content;
  };
  const shown = await review();
  // Every mark carries the tag of this process, the same one in all of them.
  const tag = /\[PHONE_([0-9a-f]{8})_1\]/.exec(shown)?.[1];
  expect(tag).toBeDefined();
  expect(shown).toContain(`--- a/x\n+++ b/x\n@@ -1,2 +1,5 @@\n- [PHONE_${tag}_1]\n+ 12025550199\n+ [PHONE_${tag}_2]\n+ [PHONE_${tag}_3]\n+[EMAIL_${tag}_1]\n+(a) => 1\n same\n`);
  vi.stubEnv("BRAAVO_MODEL_TEXT_MASKING", "");
  expect(await review()).toContain(diff);
});
