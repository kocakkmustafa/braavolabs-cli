import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyClaudeHook, defaultSettingsPath, HOOK_COMMAND, runHookReport, runSpawnHookCommand } from "../spawn-hooks";
import { RunTurns, serveRunControl } from "../spawn-turns";
import { expectMode } from "../../test-support/platform";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) { try { cleanups.pop()!(); } catch { /* gone */ } } });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "m7h-")); cleanups.push(() => rmSync(d, { recursive: true, force: true })); return d; };
const read = (p: string) => JSON.parse(readFileSync(p, "utf8")) as Record<string, any>;

describe("Claude Code hook installer", () => {
  it("creates the file when missing, installs once, reports status, and uninstalls cleanly", () => {
    const p = join(tmp(), ".claude", "settings.json");
    expect(applyClaudeHook(p, "status").message).toContain("not installed");
    expect(applyClaudeHook(p, "install")).toMatchObject({ ok: true, changed: true });
    expect(applyClaudeHook(p, "install")).toMatchObject({ ok: true, changed: false });
    const s = read(p);
    expect(s.hooks.SessionStart).toHaveLength(1);
    expect(s.hooks.SessionStart[0].hooks[0]).toMatchObject({ type: "command", command: HOOK_COMMAND });
    expect(applyClaudeHook(p, "status").message).toContain("is installed");
    expectMode(p, 0o600);
    expect(applyClaudeHook(p, "uninstall")).toMatchObject({ ok: true, changed: true });
    expect(read(p)).toEqual({});
  });
  it("keeps every other key and hook, also one that shares our entry", () => {
    const p = join(tmp(), "settings.json");
    const other = { type: "command", command: "echo hi" };
    writeFileSync(p, JSON.stringify({ model: "x", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [other] }], SessionStart: [{ hooks: [other] }, "odd", 7] } }), { mode: 0o640 });
    chmodSync(p, 0o640);
    applyClaudeHook(p, "install");
    const shared = read(p);
    shared.hooks.SessionStart[0].hooks.push({ type: "command", command: HOOK_COMMAND }); // someone merged it into their entry
    writeFileSync(p, JSON.stringify(shared));
    expectMode(p, 0o640);
    applyClaudeHook(p, "uninstall");
    const s = read(p);
    expect(s.model).toBe("x");
    expect(s.hooks.PreToolUse).toHaveLength(1);
    expect(s.hooks.SessionStart).toEqual([{ hooks: [other] }, "odd", 7]);
    expect(JSON.stringify(s)).not.toContain(HOOK_COMMAND);
  });
  it("odd stored data is refused and left byte for byte unchanged", () => {
    const d = tmp();
    for (const [i, body] of ['{"hooks":"nope"}', '{"hooks":{"SessionStart":"x"}}', "[]", "not json", "null"].entries()) {
      const p = join(d, `s${i}.json`);
      writeFileSync(p, body);
      const r = applyClaudeHook(p, "install");
      expect(r.ok).toBe(false);
      expect(r.message).toContain("left unchanged");
      expect(readFileSync(p, "utf8")).toBe(body);
      expect(applyClaudeHook(p, "uninstall").ok).toBe(false);
    }
  });
  it("a symlinked settings file is written through, the link stays; a dangling link is refused", () => {
    const d = tmp();
    const real = join(d, "dotfiles-settings.json");
    writeFileSync(real, '{"a":1}');
    const link = join(d, "settings.json");
    symlinkSync(real, link);
    applyClaudeHook(link, "install");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(real).hooks.SessionStart).toHaveLength(1);
    expect(read(real).a).toBe(1);
    const dangling = join(d, "dangling.json");
    symlinkSync(join(d, "missing.json"), dangling);
    expect(applyClaudeHook(dangling, "install").ok).toBe(false);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
  });
  it("the command checks its arguments and uses --settings", () => {
    const d = tmp(); const p = join(d, "x.json");
    const out: string[] = []; const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l), settingsPath: join(d, "default.json") };
    expect(runSpawnHookCommand(["claude"], io)).toBe(2);
    expect(runSpawnHookCommand(["codex", "install"], io)).toBe(2);
    expect(runSpawnHookCommand(["claude", "install", "--settings"], io)).toBe(2);
    expect(runSpawnHookCommand(["claude", "install", "--settings", p], io)).toBe(0);
    expect(read(p).hooks.SessionStart).toHaveLength(1);
    expect(runSpawnHookCommand(["claude", "status"], io)).toBe(0);
    expect(out.at(-1)).toContain("not installed"); // the default file, not x.json
  });
});

describe("settings location", () => {
  it("follows CLAUDE_CONFIG_DIR, else ~/.claude", () => {
    expect(defaultSettingsPath({ CLAUDE_CONFIG_DIR: "/a/b" }, "/home/u")).toBe(join("/a/b", "settings.json"));
    expect(defaultSettingsPath({}, "/home/u")).toBe(join("/home/u", ".claude", "settings.json"));
  });
});

describe("hook-report", () => {
  it("inside a spawned run it reports the session id to the control socket; the run records the official source", async () => {
    const dir = tmp();
    const turns = new RunTurns({ program: "claude", dir });
    turns.launch();
    const c = await serveRunControl(turns, dir);
    cleanups.push(() => c.close());
    const env = { BRAAVO_RUN_ID: turns.runId, BRAAVO_RUN_CONTROL: c.address };
    const io = { out: () => {}, err: () => {}, env, stdin: async () => JSON.stringify({ session_id: "11111111-2222-3333-4444-555555555555", hook_event_name: "SessionStart" }) };
    expect(await runHookReport(io)).toBe(0);
    expect(turns.snapshot().providerSession).toEqual({ id: "11111111-2222-3333-4444-555555555555", source: "claude-hook-session_id" });
    expect(turns.snapshot().turns[0].idSource).toBe("braavo-wrapper"); // Claude exposes no turn id: still minted
  });
  it("never fails and never speaks: outside a run, with bad input or a dead socket", async () => {
    const out: string[] = []; const err: string[] = [];
    const base = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    expect(await runHookReport({ ...base, env: {}, stdin: async () => "{}" })).toBe(0);
    expect(await runHookReport({ ...base, env: { BRAAVO_RUN_ID: "run_0000000000000001", BRAAVO_RUN_CONTROL: "/nonexistent/x.sock" }, stdin: async () => JSON.stringify({ session_id: "s" }) })).toBe(0);
    expect(await runHookReport({ ...base, env: { BRAAVO_RUN_ID: "run_0000000000000001", BRAAVO_RUN_CONTROL: "/nonexistent/x.sock" }, stdin: async () => "not json" })).toBe(0);
    expect(await runHookReport({ ...base, env: { BRAAVO_RUN_ID: "bad", BRAAVO_RUN_CONTROL: "/x" }, stdin: async () => JSON.stringify({ session_id: 5 }) })).toBe(0);
    expect(out).toEqual([]); expect(err).toEqual([]);
  });
  it("another run's socket refuses an id reported for a different run id", async () => {
    const dir = tmp();
    const turns = new RunTurns({ program: "claude", dir });
    turns.launch();
    const c = await serveRunControl(turns, dir);
    cleanups.push(() => c.close());
    const io = { out: () => {}, err: () => {}, env: { BRAAVO_RUN_ID: "run_0000000000000002", BRAAVO_RUN_CONTROL: c.address }, stdin: async () => JSON.stringify({ session_id: "sess" }) };
    expect(await runHookReport(io)).toBe(0);
    expect(turns.snapshot().providerSession).toBeUndefined();
  });
});
