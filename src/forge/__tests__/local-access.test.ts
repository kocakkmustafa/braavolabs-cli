// EK1-06: the command, the system's question, the two wire formats and the places that end or carry the access.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccessView } from "../../daemon/gateway";
import { CONFIRM_SCRIPT, systemConfirm, type ExecFile } from "../../daemon/gateway-confirm";
import { anthropic, openai, providerFields, WireError } from "../../daemon/gateway-wire";
import { renderPlist } from "../../daemon/launchd";
import { DaemonRequestError } from "../daemon-client";
import { renderHelp } from "../help";
import { localAccessCommand } from "../local-access";
import { setLocale } from "../locale";
import { localAccessRows } from "../locale-local-access";
import { makeUi } from "../ui";

afterEach(() => { vi.unstubAllEnvs(); setLocale("en"); });

const view: AccessView = { id: "la_1", name: "Editor\u001b[31m", companyId: "co_1", companyName: "Acme", models: ["GROQ/m"], limitUsd: 5, spentUsd: 0.5, calls: 3,
  createdAt: "2026-12-25T00:00:00Z", expiresAt: "2027-01-01T00:00:00Z", lastUsedAt: null, state: "live", endedWhy: null };
function run(args: string[], flags: Record<string, string | boolean> = {}, answer: (method: string, path: string, body?: any) => unknown = () => ({}), terminal = true) {
  const out: string[] = []; const err: string[] = []; const json = vi.fn(async (method: string, path: string, body?: unknown) => answer(method, path, body));
  return localAccessCommand({ args, flags, terminal, client: { json: json as never }, print: l => out.push(l), fail: l => err.push(l) }).then(code => ({ code, out: out.join("\n"), err: err.join("\n"), json }));
}

describe("braavo local-access", () => {
  it("gives with exactly what was typed, shows the token once and says what it can do", async () => {
    const token = randomUUID();
    const r = await run(["give", "Editor"], { models: "GROQ/m, GROQ/n", limit: "2.5", days: "7" }, () => ({ access: view, token, address: "http://127.0.0.1:47318" }));
    expect(r.code).toBe(0);
    expect(r.json).toHaveBeenCalledWith("POST", "/local-access", { name: "Editor", models: ["GROQ/m", "GROQ/n"], limitUsd: 2.5, days: 7 });
    expect(r.out.split(token)).toHaveLength(2); expect(r.out).toContain("http://127.0.0.1:47318/v1"); expect(r.out).toContain("cannot see your keys"); expect(r.out).not.toContain("\u001b");
  });

  it("asks nothing of the daemon for a call it does not read exactly", async () => {
    for (const [args, flags] of [[["give", "x"], {}], [["give"], { models: "GROQ/m" }], [["give", "x", "y"], { models: "GROQ/m" }], [["give", "x"], { models: "GROQ/m", limit: true }],
      [["give", "x"], { models: "GROQ/m", limit: "5usd" }], [["give", "x"], { models: "GROQ/m", limits: "5" }], [["give", "x"], { models: "GROQ/m", json: true }],
      [["take-back"], {}], [["list", "x"], {}], [["toString"], {}]] as Array<[string[], Record<string, string | boolean>]>) {
      const r = await run(args, flags); expect(r.code, JSON.stringify([args, flags])).toBe(2); expect(r.json).not.toHaveBeenCalled();
    }
    const piped = await run(["give", "x"], { models: "GROQ/m" }, undefined, false); expect(piped.code).toBe(2); expect(piped.json).not.toHaveBeenCalled();
  });

  it("lists, shows calls and takes back one or all", async () => {
    const list = await run([], {}, () => ({ address: "http://127.0.0.1:47318", access: [view, { ...view, name: "Old", state: "ended", endedWhy: "signed-out" }] }));
    expect(list.out).toContain("$0.5000 of $5.00 used in 3 calls"); expect(list.out).toContain("ended by signing out"); expect(list.out).not.toContain("\u001b");
    const calls = await run(["calls", "la_1"], {}, () => ({ calls: [{ at: view.createdAt, model: "GROQ/m", usd: 0.1, state: "cut", inputTokens: null, outputTokens: null }] }));
    expect(calls.out).toContain("counted at its highest cost");
    expect((await run(["take-back", "la_1"], {}, () => ({ ended: 1 }))).json).toHaveBeenCalledWith("DELETE", "/local-access/la_1");
    expect((await run(["take-back", "all"], {}, () => ({ ended: 0 }))).out).toContain("ended already");
    const off = await run(["list"], {}, () => { throw new DaemonRequestError(404, "x"); }); expect(off.code).toBe(6); expect(off.err).toContain("switch on");
    const gone = await run(["calls", "x"], {}, () => { throw new DaemonRequestError(404, "There is no such access.", "NOT_FOUND"); }); expect(gone.err).toBe("There is no such access.");
  });

  it("is in the help only with the switch", () => {
    vi.stubEnv("BRAAVO_LOCAL_ADDRESS", ""); expect(renderHelp(makeUi({ tty: false }))).not.toContain("local-access");
    vi.stubEnv("BRAAVO_LOCAL_ADDRESS", "1"); expect(renderHelp(makeUi({ tty: false }))).toContain("braavo local-access give");
  });

  it("an installed daemon keeps the switch, and has none without it", () => {
    const at = { node: "/n", script: "/s", log: "/l" };
    expect(renderPlist(at)).not.toContain("EnvironmentVariables"); expect(renderPlist({ ...at, localAddress: true })).toContain("<key>BRAAVO_LOCAL_ADDRESS</key>");
  });

  it("has every text in fourteen languages", () => {
    for (const row of localAccessRows) { expect(row, row[0]).toHaveLength(14); expect(row.every(cell => cell.trim())).toBe(true); expect(new Set(row.slice(0, 2)).size, row[0]).toBe(2); }
  });
});

describe("the system's question", () => {
  it("is asked by the system tool, with the reason as an argument, and only its yes counts", async () => {
    const seen: string[][] = []; const reason = "give \"x\"; do shell script";
    const say = (stdout: string, error: Error | null = null): ExecFile => (file, args, _o, done) => { seen.push([file, ...args]); done(error, stdout); };
    expect(await systemConfirm({ platform: "darwin", exec: say("yes\n") })(reason)).toBe("yes");
    expect(seen[0]).toEqual(["/usr/bin/osascript", "-l", "JavaScript", "-e", CONFIRM_SCRIPT, reason]);
    for (const [stdout, error] of [["no", null], ["", null], ["yes, and more", null], ["yes", new Error("killed")]] as const) expect(await systemConfirm({ platform: "darwin", exec: say(stdout, error) })(reason)).toBe("no");
    expect(await systemConfirm({ platform: "darwin", exec: say("unavailable") })(reason)).toBe("unavailable");
    const never = vi.fn(); expect(await systemConfirm({ platform: "linux", exec: never as never })(reason)).toBe("unavailable"); expect(never).not.toHaveBeenCalled();
  });
  // The real window of macOS (the question exists only there), told to show nothing: it must answer, and never with a yes.
  it.runIf(process.platform === "darwin")("the real way to the system answers without a window", async () => {
    expect(["no", "unavailable"]).toContain(await systemConfirm({ silent: true })("test"));
  }, 30_000);
});

describe("the wire formats", () => {
  const tool = { id: "c1", name: "look", argumentsJson: "{\"a\":1}" };
  it("reads a tool conversation of either format into the same request", () => {
    const a = openai.parse({ model: "m", max_tokens: 9, messages: [{ role: "system", content: "s" }, { role: "user", content: "u" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "look", arguments: "{\"a\":1}" } }] }, { role: "tool", tool_call_id: "c1", content: "r" }] });
    const b = anthropic.parse({ model: "m", max_tokens: 9, system: "s", messages: [{ role: "user", content: "u" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "look", input: { a: 1 } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "r" }] }] });
    expect(a.messages).toEqual([{ role: "user", content: "u" }, { role: "assistant", content: "", toolCalls: [tool] }, { role: "tool", toolCallId: "c1", content: "r" }]);
    expect(b.messages).toEqual(a.messages); expect([a.system, b.system]).toEqual(["s", "s"]);
  });

  it("writes tool calls in either format", () => {
    const result = { text: "", calls: [tool], stop: "tool_use" as const, inputTokens: 1, outputTokens: 2 };
    expect(openai.answer("i", "m", result)).toMatchObject({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "look", arguments: "{\"a\":1}" } }] }, finish_reason: "tool_calls" }] });
    expect(anthropic.answer("i", "m", result)).toMatchObject({ content: [{ type: "tool_use", id: "c1", name: "look", input: { a: 1 } }], stop_reason: "tool_use" });
    const s = anthropic.stream("i", "m", { model: "m", messages: [], stream: true });
    const text = s.start() + s.text("t") + s.tool(tool) + s.end(result);
    expect([...text.matchAll(/"index":(\d)/g)].map(m => m[1]).join("")).toBe("000111"); expect(text).toContain("input_json_delta");
  });

  it("refuses what it does not know by name, and never repeats a text", () => {
    const base = { model: "m", max_tokens: 5, messages: [{ role: "user", content: "u" }] };
    expect(() => openai.parse({ ...base, stop: "x" })).toThrow(/^stop is not supported/);
    expect(() => anthropic.parse({ ...base, "my private words here": 1 })).toThrow(/^a field is not supported/);
    expect(() => anthropic.parse({ ...base, max_tokens: undefined })).toThrow(WireError);
    expect(() => anthropic.parse({ ...base, thinking: { type: "enabled", budget_tokens: 5 } })).toThrow(/thinking/);
    expect(() => openai.parse({ ...base, tool_choice: { type: "function", function: { name: "x" } } })).toThrow(/tool_choice/);
    for (const wrong of [null, [], "x", { ...base, messages: "x" }, { ...base, messages: [null] }, { ...base, stream: "yes" }, { ...base, max_tokens: -1 }]) {
      expect(() => openai.parse(wrong)).toThrow(WireError); expect(() => anthropic.parse(wrong)).toThrow(WireError);
    }
  });

  it("names the choice of tool as each provider wants it", () => {
    const call = { model: "m", messages: [], stream: false, topP: 0.5 };
    expect(providerFields("ANTHROPIC", { ...call, choice: "required" })).toEqual({ top_p: 0.5, tool_choice: { type: "any" } });
    expect(providerFields("GROQ", { ...call, choice: { name: "x" } })).toEqual({ top_p: 0.5, tool_choice: { type: "function", function: { name: "x" } } });
  });
});
