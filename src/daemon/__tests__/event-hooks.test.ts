import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCoder, sandboxArgv, seatbeltProfile, type CoderOptions } from "../coder";
import { loadEventHooks } from "../event-hooks";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "event-hooks-"));
  dirs.push(base);
  const user = join(base, "user");
  const root = join(base, "project");
  mkdirSync(user);
  mkdirSync(join(root, ".braavo"), { recursive: true });
  writeFileSync(join(user, "hooks.json"), JSON.stringify({
    eventCommands: { check: "local-check", report: "local-report" },
    events: { sessionStart: ["check"], sessionEnd: ["report"], preTool: ["check"] },
    projectEvents: { postTool: ["report"] },
  }));
  const project = join(root, ".braavo", "hooks.json");
  writeFileSync(project, JSON.stringify({ eventCommands: { report: "untrusted" }, events: { postTool: ["report"] } }));
  const runner = vi.fn(async (_cmd: string, _event: string, _tool: string) => true);
  const options: CoderOptions = {
    root, checkpointDir: join(base, "log"), sessionId: "test", task: "private",
    sandbox: { platform: "linux", has: () => true },
    eventHooks: loadEventHooks(user, root, true), eventRunner: runner,
    call: { ok: true, async *stream({ messages }) {
      if (messages.length > 1) return;
      yield { type: "tool_call", call: { name: "read_file", id: "id", argumentsJson: '{"path":"private"}' } };
    } },
  };
  return { root, user, project, runner, options };
}

it("uses user-defined commands only, binds events to their grant and keeps project events off by default", () => {
  const { root, user, project } = fixture();
  expect(loadEventHooks(user, root, false).postTool).toEqual([]);
  expect(loadEventHooks(user, root, true).postTool).toEqual(["local-report"]);
  writeFileSync(project, JSON.stringify({ events: { preTool: ["report"] } }));
  expect(() => loadEventHooks(user, root, true)).toThrow();
  expect(loadEventHooks(user, root, false).preTool).toEqual(["local-check"]);
});

it("rejects linked project files", () => {
  const { root, user, project } = fixture();
  rmSync(project);
  symlinkSync(join(user, "hooks.json"), project);
  expect(() => loadEventHooks(user, root, true)).toThrow();
});

it("orders session and tool events without task, path or tool input", async () => {
  const { options, runner } = fixture();
  await runCoder(options);
  expect(runner.mock.calls).toEqual([
    ["local-check", "sessionStart", ""], ["local-check", "preTool", "read_file"],
    ["local-report", "postTool", "read_file"], ["local-report", "sessionEnd", ""],
  ]);
});

it("refuses a tool before dispatch and still closes the session", async () => {
  const { options, runner } = fixture();
  runner.mockImplementation(async (_, event) => event !== "preTool");
  const events = vi.fn();
  await runCoder({ ...options, onEvent: events });
  expect(JSON.stringify(events.mock.calls)).not.toContain("private");
  expect(runner.mock.calls.map(c => c[1])).toEqual(["sessionStart", "preTool", "sessionEnd"]);
});

it("closes after a model failure and blocks before any call without sandbox", async () => {
  const { options, runner } = fixture();
  options.call.stream = async function* () { throw new Error("synthetic"); };
  await expect(runCoder(options)).rejects.toThrow("synthetic");
  expect(runner.mock.calls.map(c => c[1])).toEqual(["sessionStart", "sessionEnd"]);
  runner.mockClear();
  const result = await runCoder({ ...options, sandbox: { platform: "win32" } });
  expect(result.stopReason).toBe("sandbox_unavailable");
  expect(runner).not.toHaveBeenCalled();
});

it("keeps the event sandbox offline and the project read-only", () => {
  const { root, user } = fixture();
  const linux = sandboxArgv(root, "check", "linux", user, () => true, undefined, true)!;
  expect(linux[0]).toBe("/usr/bin/bwrap");
  expect(linux).toContain("--unshare-all");
  expect(linux).not.toContain("--bind");
  expect(linux.slice(linux.indexOf(root) - 1, linux.indexOf(root) + 2)).toEqual(["--ro-bind", root, root]);
  const mac = seatbeltProfile(undefined, undefined, 0, true);
  expect(mac).not.toContain("(allow network");
  expect(mac).not.toContain('(allow file-write* (subpath (param "ROOT"))');
});

it("refuses startup on a failed check and suppresses raw hook exceptions", async () => {
  const { options, runner } = fixture();
  runner.mockRejectedValueOnce(new Error("private"));
  const stream = vi.spyOn(options.call, "stream");
  await expect(runCoder(options)).rejects.toThrow(/^Hook failed: sessionStart$/);
  expect(stream).not.toHaveBeenCalled();
});

it("does not execute a pending tool after aborting its preTool hook", async () => {
  const { options, runner } = fixture();
  const controller = new AbortController();
  runner.mockImplementation(async (_, event) => {
    if (event === "preTool") controller.abort(new Error("cancelled"));
    return true;
  });
  const events = vi.fn();
  await expect(runCoder({ ...options, signal: controller.signal, onEvent: events })).rejects.toThrow("cancelled");
  expect(JSON.stringify(events.mock.calls)).not.toContain("private");
  expect(runner.mock.calls.map(c => c[1])).toEqual(["sessionStart", "preTool"]);
});

it("does not promote project commands through an overlapping or symlinked user root", () => {
  const { user, root } = fixture();
  expect(() => loadEventHooks(join(root, ".braavo"), root, false)).toThrow();
  rmSync(user, { recursive: true });
  symlinkSync(join(root, ".braavo"), user, "junction");
  expect(() => loadEventHooks(user, root, false)).toThrow();
});

it("stops at approval cancellation before write hooks or writes", async () => {
  const { options, root } = fixture();
  const controller = new AbortController();
  options.call.stream = async function* () {
    yield { type: "tool_call", call: { id: "1", name: "write_file", argumentsJson: '{"path":"new","content":"change"}' } };
  };
  await expect(runCoder({ ...options, signal: controller.signal,
    approve: async () => { controller.abort(new Error("cancelled")); return true; },
    hooks: { preWrite: ["true"], postWrite: [] },
  })).rejects.toThrow("cancelled");
  expect(existsSync(join(root, "new"))).toBe(false);
});

// With the real bubblewrap, which exists for Linux only.
it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/bwrap"))("checks real Linux event isolation with synthetic input", async () => {
  const { root, options } = fixture();
  const events = vi.fn();
  await runCoder({ ...options, eventRunner: undefined, sandbox: undefined, onEvent: events,
    eventHooks: { sessionStart: ['test "$BRAAVO_EVENT" = sessionStart && test "$PATH" = /usr/bin:/bin'],
      preTool: ['test "$BRAAVO_TOOL" = read_file'], postTool: ["touch blocked"], sessionEnd: ["true"] },
  });
  expect(existsSync(join(root, "blocked"))).toBe(false);
  const hooks = events.mock.calls.map(([event]) => event).filter(e => e.name === "hook");
  expect(hooks.map(e => e.summary)).toEqual(["sessionStart", "preTool", "Hook failed: postTool", "sessionEnd"]);
});
