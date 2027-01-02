import { draftRemarks } from "../../daemon/draft-remark";
import { textDigest, turnJournal } from "../../daemon/turn-rewind";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../exit-codes";
import { runPlaceRows } from "../locale-run-place";
import { quoted } from "../outside-ask";
import { runHost } from "../run-place";
import { CTRL_C, expectSelfKilled } from "../../test-support/platform";

// This fixture executes the actual compiled CLI with an isolated home and
// scripted fetch. It cannot reach a provider, a real config, or the keychain.
let buildRoot: string; let bin: string; let preload: string;
beforeAll(() => {
  const artifactDir = process.env.BRAAVO_LIFECYCLE_ARTIFACT_DIR;
  if (artifactDir) mkdirSync(artifactDir, { recursive: true });
  buildRoot = mkdtempSync(join(artifactDir ?? tmpdir(), "braavo-lifecycle-"));
  bin = join(buildRoot, "dist", "braavo.js"); preload = join(buildRoot, "isolated.cjs");
  copyFileSync(join(process.cwd(), "package.json"), join(buildRoot, "package.json"));
  symlinkSync(join(process.cwd(), "node_modules"), join(buildRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const build = spawnSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(buildRoot, "dist")],
    { cwd: process.cwd(), encoding: "utf8", timeout: 30000 });
  expect(build.error, build.stderr).toBeUndefined(); expect(build.status, build.stdout + build.stderr).toBe(0);
  writeFileSync(preload, `
const fs = require("node:fs"); const os = require("node:os");
os.freemem = () => 4 * 2 ** 30;
os.homedir = () => process.env.BRAAVO_TEST_HOME;
const scripted = JSON.parse(process.env.BRAAVO_TEST_SCRIPT); let request = 0;
if (scripted[0]?.crash) {
  const link = fs.linkSync;
  fs.linkSync = (source, target) => {
    link(source, target);
    if (scripted[0].crash === "linked" && String(source).includes(".braavo-review-")) process.kill(process.pid, "SIGKILL");
  };
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (!String(source).includes(".braavo-review-")) return rename(source, target);
    if (scripted[0].crash === "after") rename(source, target);
    process.kill(process.pid, "SIGKILL");
  };
}
if (scripted[0]?.interruptApproval || scripted[0]?.reply || scripted[0]?.answers) {
  for (const io of [process.stdin, process.stdout, process.stderr]) Object.defineProperty(io, "isTTY", { value: true });
  require("node:readline").createInterface = () => {
    const rl = new (require("node:events").EventEmitter)();
    let pending;
    rl.question = (_, answer) => {
      if (scripted[0].answers) return setImmediate(() => answer(scripted[0].answers.shift() ?? ""));
      if (scripted[0].reply) return setImmediate(() => answer(scripted[0].reply));
      pending = setTimeout(() => process.exit(99), 1500);
      setImmediate(() => ${CTRL_C});
    };
    rl.close = () => { clearTimeout(pending); rl.emit("close"); };
    return rl;
  };
}
const setTimer = globalThis.setTimeout;
let interruptWatchBackoff = false;
globalThis.setTimeout = (fn, ms, ...args) => {
  // Deliver the real signal only after the watch delay is armed. Racing a
  // zero-delay timer against a shortened 1 ms poll can issue a second GET.
  if (interruptWatchBackoff && ms === 3000) {
    interruptWatchBackoff = false;
    const timer = setTimer(fn, ms, ...args);
    setImmediate(() => ${CTRL_C});
    return timer;
  }
  return setTimer(fn, ms === 2000 || ms === 3000 ? 1 : ms, ...args);
};
globalThis.fetch = async (url, init = {}) => {
  const path = new URL(url).pathname;
  if (path.endsWith("/tool-authority")) {
    const expected = "?companyId=c_demo&agentId=a_demo&installationId=i_demo&toolName=mcp_demo_read";
    if (new URL(url).search !== expected || init.redirect !== "manual") throw new Error("Unexpected target");
  }
  fs.appendFileSync(process.env.BRAAVO_TEST_CALLS, JSON.stringify({ path, method: init.method, cache: init.cache,
    body: init.body ? JSON.parse(init.body) : undefined, authorization: init.headers?.Authorization }) + "\\n");
  const step = scripted[request++]; if (!step) throw new Error("Unexpected synthetic request");
  if (step.changeSession) fs.writeFileSync(require("node:path").join(os.homedir(), ".braavo", "config.json"), "{}");
  if (step.hold) {
    process.send("waiting");
    return new Promise(() => setInterval(() => {}, 1000));
  }
  if (step.interrupt) return new Promise((resolve, reject) => {
    if (!init.signal) return reject(new Error("Missing request cancellation signal"));
    const keepAlive = setTimer(() => reject(new Error("Synthetic signal was not delivered")), 1000);
    init.signal.addEventListener("abort", () => {
      clearTimeout(keepAlive);
      fs.writeFileSync(process.env.BRAAVO_TEST_ABORTED, "aborted"); reject(init.signal.reason);
    }, {once:true});
    setImmediate(() => ${CTRL_C});
  });
  if (step.sse) return new Response(step.sse, { headers: { "Content-Type": "text/event-stream" } });
  if (step.offline) throw new TypeError("synthetic offline");
  if (step.interruptAfterResponse) interruptWatchBackoff = true;
  return new Response(JSON.stringify(step.body), { status: step.status ?? 200,
    headers: step.snapshot ? { "Content-Type": "application/json", "Cache-Control": "private, no-store" } : {} });
};
`);
}, 40000);
afterAll(() => {
  if (buildRoot && !process.env.BRAAVO_LIFECYCLE_ARTIFACT_DIR) rmSync(buildRoot, { recursive: true, force: true });
});

interface Step { answers?: string[]; crash?: string; snapshot?: boolean; changeSession?: boolean; reply?: string; interruptApproval?: boolean; sse?: string; status?: number; body?: unknown; interrupt?: boolean; interruptAfterResponse?: boolean; offline?: boolean }
function run(args: string[], script: Step[], authenticated = true, prepare?: (home: string) => void,
  home = mkdtempSync(join(buildRoot, "home-")), input?: string, preview: boolean | "ordered" = false, extra: Record<string, string> = {}) {
  const calls = join(home, "calls.jsonl"); const aborted = join(home, "aborted");
  if (authenticated) {
    mkdirSync(join(home, ".braavo"), { mode: 0o700 });
    writeFileSync(join(home, ".braavo", "config.json"), JSON.stringify({
      apiUrl: "https://braavolabs.com/api/v1", token: "synthetic-access", defaultCompany: "synthetic-company",
    }), { mode: 0o600 });
  }
  prepare?.(home);
  const result = spawnSync(process.execPath, ["--require", preload, bin, ...args], {
    cwd: home, encoding: "utf8", timeout: 8000, input,
    env: { PATH: process.env.PATH, LANG: "C", TERM: "dumb", NO_COLOR: "1", BRAAVO_TEST_HOME: home, BRAAVO_NO_KEYCHAIN: "1",
      ...(preview ? { BRAAVO_MCP_AUTHORITY_PREVIEW: "1" } : {}),
      ...(preview === "ordered" ? { BRAAVO_ORDERED_RULES_PREVIEW: "1" } : {}), ...extra,
      BRAAVO_TEST_CALLS: calls, BRAAVO_TEST_ABORTED: aborted, BRAAVO_TEST_SCRIPT: JSON.stringify(script) },
  });
  expect(result.error).toBeUndefined();
  return { ...result, aborted: existsSync(aborted), calls: existsSync(calls)
    ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [] };
}

describe("compiled CLI lifecycle", () => {
  it.each([
    ["--pair-owner"], ["--pair-owner=secret"], ["--pair-owner", "--password=secret"],
    ["--pair-owner", "--pair-owner"], ["--pair-owner", "secret"],
  ].map(args => ({ args })))("refuses disabled or ambiguous owner arguments $args before startup", ({ args }) => {
    const result = run(["daemon", "run", "--relay", ...args], []);
    expect(result.status).toBe(EXIT.USAGE);
    expect(result.calls).toEqual([]);
    expect(result.stderr + result.stdout).not.toContain("secret");
  });
  const daemonFixture = (home: string) => {
    const dir = join(home, ".braavo", "daemon");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ pid: process.pid, port: 12345 }));
  };
  it.each([
    { status: 500, body: { error: "private" } },
    { body: { companies: [{ id: ["co_abcd"] }] } },
    { body: { companies: [null] } },
  ])("hides malformed or failed company discovery in risk mode", step => {
    const result = run(["company", "approvals", "--risk-labels"], [step], false, daemonFixture);
    expect(result.stderr).toContain("Risk unknown");
    expect(result.stderr).not.toContain("private");
    expect(result.calls.map(c => c.path)).toEqual(["/v1/companies"]);
  });
  const riskArgs = ["--company", "co_abcd", "--risk-labels"];
  it("shows fixed labels for exact pending actions with no preview, title, paths or decisions", () => {
    const id = "ap_12345678-abcd";
    const result = run(["company", "approvals", ...riskArgs, "--json"], [
      { body: { approvals: [{ id, tool: "execute", title: "private", paths: ["private"] }, { id: "ap_aaaa", tool: "execute" }, { id: ["ap_ffff"], tool: "execute" }] } },
      { body: { id, command: ["sh", "-c", "rm .env; echo private"] } },
      { status: 404, body: { error: "private" } },
    ], false, daemonFixture);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      { id, risks: ["destructive", "secret"], reviewOnly: true },
      { id: "ap_aaaa", risks: ["unknown"], reviewOnly: true },
      { risks: ["unknown"], reviewOnly: true },
    ]);
    expect(result.stderr).not.toContain("private");
    expect(result.calls.map(c => c.method)).toEqual(["GET", "GET", "GET"]);
  });

  it("uses the resolved short reference in a local review-only card", () => {
    const id = "ap_12345678-abcd";
    const result = run(["company", "approvals", "show", "ap_12345678", ...riskArgs],
      [{ body: { id, command: "git reset --hard; echo private" } }], false, daemonFixture);
    expect(result.stdout).toContain(id);
    expect(result.stdout).toContain("Potentially destructive");
    expect(result.stdout).not.toContain("private");
    expect(result.calls.map(c => c.path)).toEqual(["/v1/companies/co_abcd/approvals/ap_12345678"]);
  });

  it.each([["approve", "ap_12345678", "--risk-labels"], ["approvals", "--risk-labels=false"],
    ["approvals", "--risk-labels", "true"]])("rejects unsafe risk view arguments %j", (...args) => {
    const result = run(["company", ...args], [], false, daemonFixture);
    expect(result.status).toBe(EXIT.USAGE);
    expect(result.calls).toEqual([]);
  });

  it.each([["--project-events"], ["--event-hooks", "--plan"], ["--event-hooks", "--review-turns"], ["--event-hooks=true"], ["--event-hooks", "false", "--event-hooks"]])(
    "refuses invalid lifecycle opt-in %j before model selection", (...args) => {
      const result = run(["code", "task", ...args], [], false);
      expect(result.status).toBe(EXIT.USAGE);
      expect(result.calls).toEqual([]);
    });

  it("fails closed on a project event without a user grant", () => {
    const result = run(["code", "task", "--dir", "project", "--event-hooks", "--project-events"], [], false, home => {
      mkdirSync(join(home, "project", ".braavo"), { recursive: true });
      writeFileSync(join(home, "project", ".braavo", "hooks.json"), '{"events":{"sessionStart":["private"]}}');
    });
    expect(result.stderr).toContain("Invalid or unauthorized event hooks");
    expect(result.stderr).not.toContain("private");
    expect(result.calls).toEqual([]);
  });

  it.each([["task"], ["undo"], ["task", "--yes"], ["task", "--shell"], ["task", "--project-hooks"]])(
    "requires interactive, isolated turn review before model discovery %j", (...args) => {
      const result = run(["code", ...args, "--review-turns"], [], false);
      expect(result.status).toBe(args.length === 1 && args[0] === "task" ? EXIT.GENERAL : EXIT.USAGE);
      expect(result.calls).toEqual([]);
    });

  const importArgs = ["setup", "--import-settings", "claude", "--dir", ".", "--json"];
  const seedSettings = (home: string) => writeFileSync(join(home, "settings.json"),
    JSON.stringify({ model: "claude-sonnet-5-5", effortLevel: "low", env: { TOKEN: "private" }, hooks: ["private"] }));
  it("imports only normalized preferences offline, then selects the saved model without provider fallback", () => {
    let folder = "";
    const result = run([...importArgs, "--yes"], [], false, home => { folder = home; seedSettings(home); });
    expect(result.status, result.stderr).toBe(0);
    const data = JSON.parse(result.stdout);
    expect(data).toEqual({ id: expect.stringMatching(/^[a-f0-9]{32}$/), model: "ANTHROPIC/claude-sonnet-5-5", effort: "low" });
    expect(result.calls).toEqual([]);
    expect(result.stderr).not.toContain("private");
    const file = data.id + ".json";
    const code = run(["code", "synthetic", "--preset", data.id], [], false, home => {
      mkdirSync(join(home, ".braavo", "presets"), { recursive: true });
      copyFileSync(join(folder, ".braavo", "presets", file), join(home, ".braavo", "presets", file));
    });
    expect(code.stderr).toContain("no anthropic key");
    expect(code.calls).toEqual([]);
  });

  it.each([[], ["--yes", "true"], ["--approval", "private"]])("refuses unconfirmed settings import %j", (...extra) => {
    let folder = "";
    const result = run([...importArgs, ...extra], [], false, home => { folder = home; seedSettings(home); });
    expect(result.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(existsSync(join(folder, ".braavo", "presets"))).toBe(false);
    expect(result.calls).toEqual([]);
  });

  it.each([["undo"], ["task", "--model=OLLAMA/local"], ["task", "--effort=high"], ["task", "--preset", "other"]])(
    "rejects ambiguous preset use before dispatch %j", (...args) => {
      const result = run(["code", ...args, "--preset", "a".repeat(32)], [], false);
      expect(result.status).toBe(EXIT.USAGE);
      expect(result.calls).toEqual([]);
    });

  it("does not fall back to automatic discovery on an absent preset", () => {
    const result = run(["code", "synthetic", "--preset", "a".repeat(32)], [], false);
    expect(result.stderr).toContain("Unknown or invalid local preset");
    expect(result.calls).toEqual([]);
  });

  it("inspects project metadata offline only with explicit opt-in", () => {
    const seed = (home: string) => {
      writeFileSync(join(home, "AGENTS.md"), "private");
      mkdirSync(join(home, ".agents", "skills", "demo"), { recursive: true });
      writeFileSync(join(home, ".agents", "skills", "demo", "SKILL.md"), "---\nname: demo\n---\nprivate");
    };
    const result = run(["skills", "inspect", "--project-formats", "--json"], [], false, seed);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ instructions: [{ file: "AGENTS.md", characters: 7 }],
      skills: [{ file: ".agents/skills/demo/SKILL.md", name: "demo" }], limited: false });
    expect(result.calls).toEqual([]);
    const off = run(["skills", "inspect", "--json"], [], false, seed);
    expect(off.status).not.toBe(0);
    expect(off.calls).toEqual([]);
  });

  const toolsInventory = [
    { body: { models: [{ name: "a" }, { name: "b" }, { name: "c-tools" }] } },
    { body: { capabilities: ["completion", "tools"] } }, { body: { capabilities: ["completion"] } },
    { status: 503, body: { error: "private" } },
  ];
  it("labels reported tool support without claiming live verification", () => {
    const result = run(["models", "--check-local"], toolsInventory, false);
    expect(result.stdout).toContain("metadata only, unverified");
    expect(result.stdout).toContain("a | Declared");
    expect(result.stdout).toContain("b | Not declared");
    expect(result.stdout).toContain("c-tools | Unknown support");
    expect(result.stdout).not.toContain("private");
    expect(result.stdout).toContain("direct (BYOK)");
    expect(result.calls.map(c => c.path)).toEqual(["/api/tags", "/api/show", "/api/show", "/api/show"]);
  });
  it("exposes tool declarations as unverified JSON", () => {
    const result = run(["models", "--check-local", "--json"], toolsInventory, false);
    expect(JSON.parse(result.stdout)).toEqual({ ollamaReachable: true, verified: false,
      models: [{ model: "a", tools: "declared" }, { model: "b", tools: "not-declared" }, { model: "c-tools", tools: "unknown" }] });
  });
  it("shows the tool-call test result beside the declaration for the same name and digest only", () => {
    const digest = "a".repeat(64);
    const row = (model: string, result: string) => ({ model, digest, runtime: "0.0.0", testedOn: "2027-01-01", result });
    // The shipped table is empty: fill the compiled copy for this case only.
    const table = join(buildRoot, "dist", "forge", "tool-call-table.js");
    const shipped = readFileSync(table, "utf8");
    const inventory = [
      { body: { models: [{ name: "a", digest }, { name: "b", digest: "sha256:" + digest }, { name: "c", digest: "b".repeat(64) }] } },
      { body: { capabilities: ["completion", "tools"] } }, { body: { capabilities: ["completion"] } },
      { body: { capabilities: ["completion", "tools"] } },
    ];
    try {
      writeFileSync(table, `exports.TOOL_CALL_TABLE = ${JSON.stringify([row("a", "passed"), row("b", "failed"), row("c", "passed")])};`);
      const text = run(["models", "--check-local"], inventory, false);
      expect(text.stdout).toContain("a | Declared | Passed our tool-call test\n");
      expect(text.stdout).toContain("b | Not declared | Failed our tool-call test\n");
      expect(text.stdout).toContain("c | Declared\n");
      const json = run(["models", "--check-local", "--json"], inventory, false);
      expect(JSON.parse(json.stdout).models).toEqual([{ model: "a", tools: "declared", toolCallTest: "passed" },
        { model: "b", tools: "not-declared", toolCallTest: "failed" }, { model: "c", tools: "declared" }]);
    } finally { writeFileSync(table, shipped); }
    const empty = run(["models", "--check-local"], inventory, false);
    expect(empty.stdout).toContain("a | Declared\n");
    expect(empty.stdout).not.toContain("tool-call test");
  });
  it("does not probe capabilities by default", () => {
    expect(run(["models"], toolsInventory, false).calls).toEqual([{ path: "/api/tags" }]);
  });

  const inventory = [{ body: { models: [{ name: "large", size: 6 * 2 ** 30 }, { name: "small", size: 2 ** 30 }] } },
      { body: { data: [{ id: "unknown" }, { id: "unsafe\x1b" }] } }];
  it("checks only eligible local models on explicit setup opt-in", () => {
    const result = run(["setup", "--check-local", "true", "--json"], [...inventory, { body: { capabilities: ["completion"] } }], false);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ usable: true, suggestions: { light: { model: "small" } },
      fit: { rows: [{ fit: "insufficient" }, { fit: "estimated" }] } });
    expect(result.stdout).not.toContain("unsafe");
    expect(result.calls[2]).toEqual({ path: "/api/show", method: "POST", body: { model: "small" } });
  });

  it("explains missing local capability evidence", () => {
    const unknown = run(["setup", "--check-local"], [...inventory, { offline: true }], false);
    expect(unknown.stdout).toContain("No recommendation");
    expect(unknown.stdout).toContain("Insufficient free RAM");
  });

  it("skips capability requests by default", () => {
    expect(run(["setup", "--json"], inventory, false).calls).toHaveLength(2);
  });

  it.each([
    { status: 503, body: { error: "private" }, diagnostic: "Ollama request failed (503)" },
    { status: 200, body: { models: [null] }, diagnostic: "Invalid response" },
  ])("keeps the direct provider table on model discovery failure ($status)", step => {
    const result = run(["models", "list"], [step], false);
    expect(result.status).toBe(EXIT.OK);
    expect(result.stdout).toContain(step.diagnostic);
    expect(result.stdout).toContain("direct (BYOK)");
    expect(result.stdout).not.toMatch(/private|not reachable|ollama pull/);
    expect(result.calls).toEqual([{ path: "/api/tags" }]);
  });

  it("keeps a first keyless local chat local and never prints malformed output as an answer", () => {
    const replies = [{ body: { models: [{ name: "installed" }] } }];
    const args = ["local", "hello"];
    const good = run(args, [...replies, { body: { message: { content: "first reply" } } }], false);
    expect(good.status).toBe(EXIT.OK);
    expect(good.stdout).toBe("first reply\n");
    expect(good.calls).toEqual([
      { path: "/api/tags" },
      { path: "/api/chat", method: "POST", body: { model: "installed", stream: false, messages: [{ role: "user", content: "hello" }] } },
    ]);
    const bad = run(args, [...replies, { body: { message: { content: { private: true } } } }], false);
    expect(bad.status).toBe(EXIT.GENERAL);
    expect(bad.calls).toEqual(good.calls);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain("Invalid response");
    expect(bad.stderr).not.toContain("private");
  });

  it("executes explicit model selection through pending/running/completed polling", () => {
    const result = run(["ask", "synthetic question", "--models", "CEREBRAS/gpt-oss-120b", "--reasoning-effort", "high"], [
      { status: 201, body: { id: "research", status: "PENDING" } }, { body: { status: "RUNNING" } },
      { body: { status: "COMPLETED", findings: { multiModel: { finalAnswer: "Synthetic complete answer" } } } },
    ]);
    expect(result.status).toBe(EXIT.OK); expect(result.stdout).toContain("Synthetic complete answer");
    expect(result.calls.map(call => call.path)).toEqual(["/api/v1/research/compare/selected", "/api/v1/research/research", "/api/v1/research/research"]);
    expect(result.calls[0].body).toEqual({ companyId: "synthetic-company", query: "synthetic question",
      selections: [{ provider: "CEREBRAS", model: "gpt-oss-120b", reasoningEffort: "high" }] });
  });

  it.each(["FAILED", "CANCELLED"])("reports terminal compare %s without synthesis", status => {
    const result = run(["ask", "synthetic question"], [{ body: { id: "research" } }, { body: { status, error: "synthetic failure" } }]);
    expect(result.status).toBe(EXIT.API); expect(result.stderr).toContain(`Compare ${status.toLowerCase()}: The server’s message:\n  synthetic failure\n`);
    expect(result.stdout).not.toContain("synthesis"); expect(result.calls).toHaveLength(2);
  });

  it.each(["COMPLETED", "FAILED", "CANCELLED"])("explicit cancel preserves stored %s in JSON", status => {
    const result = run(["cancel", "a/b c", "--yes", "--json"], [{ body: { success: true, status } }]);
    expect(result.status).toBe(EXIT.OK); expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ id: "a/b c", action: "cancel", result: { success: true, status } });
    expect(result.calls).toEqual([{ path: "/api/v1/research/a%2Fb%20c/cancel", method: "POST", body: {}, authorization: "Bearer synthetic-access" }]);
  });

  it.each([{ flags: [] }, { flags: ["--yes", "true"] }, { flags: ["--yes", "--approval", "unverified"] }])("cancel refuses missing or unverified confirmation %j", ({ flags }) => {
    const result = run(["cancel", "research", "--json", ...flags], []);
    expect(result.status).toBe(EXIT.CONFIRMATION_REQUIRED); expect(result.stdout).toBe(""); expect(result.calls).toEqual([]);
  });

  it("cancel requires auth before dispatch", () => {
    const result = run(["cancel", "research", "--yes", "--json"], [], false);
    expect(result.status).toBe(EXIT.AUTH); expect(result.stdout).toBe(""); expect(result.calls).toEqual([]);
  });

  it("cancel requires an ID before dispatch", () => {
    const result = run(["cancel", "--yes"], []);
    expect(result.status).toBe(EXIT.USAGE); expect(result.calls).toEqual([]);
  });

  it.each([[401, EXIT.AUTH], [404, EXIT.NOT_FOUND], [503, EXIT.API]])("cancel HTTP %s returns documented exit %s without success", (status, exit) => {
    const result = run(["cancel", "research", "--yes", "--json"], [{ status, body: { error: "synthetic error" } }]);
    expect(result.status).toBe(exit); expect(result.stdout).toBe(""); expect(result.stderr).toContain("synthetic error"); expect(result.calls).toHaveLength(1);
  });

  it.each([{}, { success: false, status: "CANCELLED" }, { success: true, status: "RUNNING" }])("cancel fails closed on malformed success %j", body => {
    const result = run(["cancel", "research", "--yes", "--json"], [{ body }]);
    expect(result.status).toBe(EXIT.API); expect(result.stdout).toBe(""); expect(result.stderr).toContain("Invalid cancellation response"); expect(result.calls).toHaveLength(1);
  });

  it.each(["COMPLETED", "FAILED", "CANCELLED", "STOPPED"])("watch emits one final JSON document for %s", status => {
    const result = run(["watch", "a/b c", "--json"], [{ body: { status: "RUNNING" } }, { body: { status } }]);
    expect(result.status).toBe(status === "COMPLETED" ? EXIT.OK : EXIT.GENERAL);
    expect(JSON.parse(result.stdout)).toEqual({ id: "a/b c", status, terminal: true }); expect(result.stderr).toBe("");
    expect(result.calls.map(call => call.path)).toEqual(["/api/v1/runs/a%2Fb%20c", "/api/v1/runs/a%2Fb%20c"]);
  });

  it.each(["ask", "watch"])("Ctrl-C aborts an active %s request and leaves remote cancellation explicit", command => {
    const script = command === "ask" ? [{ body: { id: "research" } }, { interrupt: true }] : [{ interrupt: true }];
    const result = run(command === "ask" ? ["ask", "synthetic question"] : ["watch", "run", "--json"], script);
    expect(result.status).toBe(EXIT.INTERRUPTED); expect(result.aborted).toBe(true);
    expect(result.stderr).toContain(command === "ask" ? "braavo cancel research --yes" : "braavo stop run --yes");
    expect(result.calls).toHaveLength(command === "ask" ? 2 : 1);
    expect(result.calls.every(call => !/\/(cancel|stop)$/.test(call.path))).toBe(true);
    if (command === "watch") expect(result.stdout).toBe("");
  });

  it("Ctrl-C interrupts compare submission before a session ID is known", () => {
    const result = run(["ask", "synthetic question"], [{ interrupt: true }]);
    expect(result.status).toBe(EXIT.INTERRUPTED); expect(result.aborted).toBe(true);
    expect(result.stderr).toContain("inspect research sessions before retrying");
    expect(result.calls).toHaveLength(1); expect(result.calls[0].method).toBe("POST");
  });

  it("Ctrl-C stops a watch backoff without another poll", () => {
    const result = run(["watch", "run", "--json"], [{ body: { status: "RUNNING" }, interruptAfterResponse: true }]);
    expect(result.status).toBe(EXIT.INTERRUPTED); expect(result.calls).toHaveLength(1); expect(result.stdout).toBe("");
  });

  const waits = { status: "PAUSED", waitingFor: { kind: "milestone", name: "Draft ready" } };
  const reason = "Paused: waits for an independent check of a milestone: Draft ready";

  it("watch says why a run is paused, once and again after it went on", () => {
    const result = run(["watch", "run"], [waits, waits, { status: "RUNNING" }, waits, { status: "COMPLETED" }].map(body => ({ body })));
    expect(result.status).toBe(EXIT.OK);
    expect(result.stdout.split(reason)).toHaveLength(3);
    expect(result.stdout.indexOf(reason)).toBeLessThan(result.stdout.indexOf("RUNNING"));
  });

  it("runs says why each paused run waits", () => {
    const result = run(["runs"], [{ body: { runs: [{ id: "run_1", pipelineId: "p", status: "PAUSED" }, { id: "run_2", pipelineId: "p", status: "RUNNING" }] } }, { body: waits }]);
    expect(result.status).toBe(EXIT.OK);
    expect(result.stdout).toMatch(/run_1.*\n  Paused: waits for an independent check of a milestone: Draft ready\n.*run_2/);
    expect(result.calls.map(call => call.path)).toEqual(["/api/v1/dashboard/runs", "/api/v1/runs/run_1"]);
  });

  it("run emits the actual started run as JSON", () => {
    const body = { id: "run", status: "PENDING", jobId: "job" };
    const result = run(["run", "a/b c", "--yes", "--json"], [{ status: 201, body }]);
    expect(result.status).toBe(EXIT.OK); expect(JSON.parse(result.stdout)).toEqual(body); expect(result.stderr).toBe("");
    expect(result.calls).toEqual([{ path: "/api/v1/pipelines/a%2Fb%20c/run", method: "POST", body: { input: {} }, authorization: "Bearer synthetic-access" }]);
  });

  it("stop acknowledges the actual pipeline CANCELLED response", () => {
    const result = run(["stop", "a/b c", "--yes", "--json"], [{ body: { success: true, status: "CANCELLED" } }]);
    expect(result.status).toBe(EXIT.OK); expect(JSON.parse(result.stdout)).toMatchObject({ action: "stop", result: { status: "CANCELLED" } });
    expect(result.calls[0].path).toBe("/api/v1/runs/a%2Fb%20c/stop");
  });

  it.each(["run", "stop"])("%s rejects malformed success without a retry", command => {
    const result = run([command, "target", "--yes", "--json"], [{ body: {} }]);
    expect(result.status).toBe(EXIT.API); expect(result.stdout).toBe(""); expect(result.stderr).toContain(`Invalid ${command} response`);
    expect(result.calls).toHaveLength(1);
  });

  it("watch rejects malformed status instead of waiting forever", () => {
    const result = run(["watch", "run", "--json"], [{ body: {} }]);
    expect(result.status).toBe(EXIT.API); expect(result.stdout).toBe(""); expect(result.calls).toHaveLength(1);
  });
});

describe("read-only platform MCP restrictions", () => {
  const args = ["mcp", "restrictions", "mcp_demo_read", "--tenant", "t_demo", "--account", "u_demo",
    "--company", "c_demo", "--agent", "a_demo", "--installation", "i_demo"];
  const body = { version: "mcp-authority.v1", tenantId: "t_demo", accountId: "u_demo", companyId: "c_demo",
    agentId: "a_demo", installationId: "i_demo", toolName: "mcp_demo_read", authorizationRevision: "a".repeat(64),
    baseline: "require-approval", effective: "require-approval" };
  const step = { snapshot: true, body };
  const read = (script: Step[], extra: string[] = [], prepare?: (home: string) => void) =>
    run([...args, ...extra], script, true, prepare, undefined, undefined, true);

  it("is off by default and refuses ambiguous targets before HTTP", () => {
    const off = run(args, [step, step]);
    expect(off.status).not.toBe(0);
    expect(off.calls).toEqual([]);
    for (const flags of [["--agent", "other"], ["--api", "https://example.org"], ["--yes"], ["--revision", "bad"]]) {
      const result = read([], flags);
      expect(result.status).toBe(EXIT.USAGE);
      expect(result.calls).toEqual([]);
    }
  });

  it("shows matching #652 restrictions without returning credentials or dispatch authority", () => {
    const result = read([step, step], ["--json", "--revision", body.authorizationRevision]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ version: body.version, toolName: body.toolName, baseline: body.baseline,
      effective: body.effective, authorizationRevision: body.authorizationRevision, authorized: false });
    expect(result.calls).toEqual(Array(2).fill({ path: "/api/v1/marketplace/tool-authority",
      method: "GET", cache: "no-store", authorization: "Bearer synthetic-access" }));
    const deny = { ...step, body: { ...body, effective: "deny" } };
    const human = read([deny, deny]);
    expect(human.stdout).toContain("Blocked");
    expect(human.stdout).toContain("Approval required");
    expect(human.stdout).toContain("No tool was run");
  });

  it.each([400, 401, 404])("never reuses an earlier snapshot after HTTP %i", status => {
    const result = read([step, { status, body: { error: "private" } }], ["--json"]);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private");
    expect(result.calls).toHaveLength(2);
  });

  it.each([{ authorizationRevision: "b".repeat(64) }, { effective: "deny" }, { accountId: "other" }])(
    "discards a changed snapshot %#", patch => {
      const result = read([step, { ...step, body: { ...body, ...patch } }]);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
    });

  it("rejects a stale pin, cacheable snapshot or concurrent logout", () => {
    for (const result of [read([step, step], ["--revision", "b".repeat(64)]),
      read([{ body }, step]), read([{ ...step, changeSession: true }, step])]) {
      expect(result.status).not.toBe(0);
      expect(result.calls).toHaveLength(1);
      expect(result.stdout).toBe("");
    }
  });
});

// EK2-03: the ordered-rules verdict on the server's current policy version.
describe("platform MCP ordered verdict", () => {
  const args = ["mcp", "restrictions", "mcp_demo_read", "--tenant", "t_demo", "--account", "u_demo",
    "--company", "c_demo", "--agent", "a_demo", "--installation", "i_demo", "--ordered"];
  const scope = { tenantId: "t_demo", accountId: "u_demo", companyId: "c_demo", agentId: "a_demo",
    installationId: "i_demo", toolName: "mcp_demo_read", authorizationRevision: "a".repeat(64) };
  const verdict = { snapshot: true, body: { version: "ordered-verdict.v1", ...scope, policyRevision: "7", effect: "require-approval" } };
  const restriction = { snapshot: true, body: { version: "mcp-authority.v1", ...scope, baseline: "require-approval", effective: "require-approval" } };
  const order = [verdict, restriction, restriction, verdict];
  const read = (script: Step[], extra: string[] = [], preview: boolean | "ordered" = "ordered") =>
    run([...args, ...extra], script, true, undefined, undefined, undefined, preview);

  it("needs its own preview switch and refuses a pin without --ordered before HTTP", () => {
    for (const result of [read(order, [], true), read(order, [], false)]) {
      expect(result.status).not.toBe(0);
      expect(result.calls).toEqual([]);
    }
    const unpinned = run([...args.slice(0, -1), "--policy", "7"], order, true, undefined, undefined, undefined, "ordered");
    expect(unpinned.status).toBe(EXIT.USAGE);
    expect(unpinned.calls).toEqual([]);
    for (const bad of [["--policy", "0"], ["--policy", "abc"], ["--policy"]]) {
      const result = read(order, bad);
      expect(result.status).toBe(EXIT.USAGE);
      expect(result.calls).toEqual([]);
    }
  }, 20000);

  it("shows the server verdict with both pinned revisions and grants nothing", () => {
    const result = read(order, ["--json", "--policy", "7", "--revision", scope.authorizationRevision]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ version: "ordered-verdict.v1", toolName: scope.toolName,
      baseline: "require-approval", effective: "require-approval", authorizationRevision: scope.authorizationRevision,
      policyRevision: "7", authorized: false });
    expect(result.calls.map(c => c.path)).toEqual([
      "/api/v1/marketplace/tool-authority/ordered", "/api/v1/marketplace/tool-authority",
      "/api/v1/marketplace/tool-authority", "/api/v1/marketplace/tool-authority/ordered"]);
    const deny = { ...verdict, body: { ...verdict.body, effect: "deny" } };
    const human = read([deny, restriction, restriction, deny]);
    expect(human.status, human.stderr).toBe(0);
    expect(human.stdout).toContain("Blocked");
    expect(human.stdout).toContain(scope.authorizationRevision + "/7");
    expect(human.stdout).toContain("No tool was run");
  }, 20000);

  it.each([
    [["--policy", "6"], order],
    [[], [verdict, restriction, restriction, { ...verdict, body: { ...verdict.body, policyRevision: "8" } }]],
    [[], [verdict, restriction, restriction, { ...verdict, body: { ...verdict.body, effect: "deny" } }]],
    [[], [{ ...verdict, body: { ...verdict.body, effect: "inherit" } }]],
    [[], [verdict, { ...restriction, body: { ...restriction.body, baseline: "deny", effective: "deny" } }, { ...restriction, body: { ...restriction.body, baseline: "deny", effective: "deny" } }, verdict]],
  ] as Array<[string[], Step[]]>)("refuses a stale, moved, relaxing or weaker verdict %#", (extra, script) => {
    const result = read(script, extra);
    expect(result.status).toBe(EXIT.VERIFICATION_FAILED);
    expect(result.stdout).toBe("");
  });
});

describe("offline pre-import permissions", () => {
  const args = ["skills", "catalog", "--import-from", "micro-app", "--dir", "."];
  // EK3-06 #642 synthetic CLI fixture with its optional plugin.
  const bundle = {
    schemaVersion: "2", name: "Example", description: null, version: "1.0.0", syntheticDataRef: null,
    agents: [{ handle: "agent-1", name: "Reporter", role: "writer", model: "local", maxTokens: 256, toolNames: ["list"] }],
    pipelines: [], connectorRequests: [{ provider: "demo", scopes: ["items:read"] }],
    skillRequests: [{ name: "summary", version: "1.0.0", permissions: ["items:read"] }],
    pluginRequests: [{ name: "formatter", version: "1.0.0", permissions: ["items:read"] }],
  };
  const prepare = (home: string) => writeFileSync(join(home, "manifest.json"), JSON.stringify(bundle));
  it("shows four request groups without writes, credentials or a grant", () => {
    const home = mkdtempSync(join(buildRoot, "preview-"));
    const result = run(args, [], false, prepare, home);
    expect(result.status, result.stderr).toBe(0);
    for (const term of ["Skill", "Plugin", "Connector", "Agent", "items:read", "formatter", "summary", "demo", "list", "No access granted"])
      expect(result.stdout).toContain(term);
    expect(result.stdout).not.toMatch(/Example|Reporter|writer/);
    expect(result.calls).toEqual([]);
    expect(existsSync(join(home, ".braavo", "external-catalogs"))).toBe(false);
    const json = run([...args, "--json"], [], false, undefined, home);
    expect(JSON.parse(json.stdout)).toMatchObject({ schemaVersion: "2", access: "requested", authorized: false,
      skillRequests: bundle.skillRequests, pluginRequests: bundle.pluginRequests, connectorRequests: bundle.connectorRequests,
      agents: [{ handle: "agent-1", toolNames: ["list"] }] });
  });
  it("shows only explicit local restrictions and rejects an invalid comparison", () => {
    const home = mkdtempSync(join(buildRoot, "preview-"));
    prepare(home);
    const file = join(home, "review.json");
    writeFileSync(file, JSON.stringify({ contract: "g28.v1", denied: [
      { kind: "connector", target: "demo", permissions: ["items:read"] },
    ] }));
    const cmd = [...args, "--review-dir", "."];
    const result = run(cmd, [], false, undefined, home);
    expect(result.stdout).toContain("Locally denied · items:read");
    expect(result.calls).toEqual([]);
    writeFileSync(file, '{"mode":"allow"}');
    const invalid = run(cmd, [], false, undefined, home);
    expect(invalid.status).not.toBe(0);
    expect(invalid.stdout).toBe("");
  });
  it.each([["--yes"], ["--install"], ["--external", "x"], ["--import-from", "claude"], ["--json", "true"]])(
    "rejects mixed preview modes %s", (...extra) => {
      const result = run([...args, ...extra], [], false, prepare);
      expect(result.status).toBe(EXIT.USAGE);
      expect(result.calls).toEqual([]);
    });
  // EK3-02: the shared policy is read per tool from the platform, only on the preview switch.
  describe("shared policy before installation", () => {
    const withTools = (home: string) => writeFileSync(join(home, "manifest.json"), JSON.stringify({
      ...bundle, connectorRequests: [{ provider: "demo", scopes: ["read"] }] }));
    const policy = ["--company", "c_demo", "--agent", "a_demo", "--installation", "i_demo"];
    const answer = (effective: string) => ({ snapshot: true, body: { toolName: "mcp_demo_read", effective, previewOnly: true, revision: "a".repeat(64) } });
    it("is off without the preview switch and refuses partial targets before HTTP", () => {
      const off = run([...args, ...policy], [answer("deny")], true, withTools);
      expect(off.stderr).toContain("preview is disabled");
      expect(off.status).not.toBe(0);
      expect(off.calls).toEqual([]);
      const partial = run([...args, "--company", "c_demo"], [], true, withTools, undefined, undefined, true);
      expect(partial.status).toBe(EXIT.USAGE);
      expect(partial.calls).toEqual([]);
    });
    it("shows the server restriction beside the request and never a grant", () => {
      const result = run([...args, ...policy, "--json"], [answer("require-approval")], true, withTools, undefined, undefined, true);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).policy).toEqual({ source: "platform", status: "available", authorized: false, unchecked: 0,
        revision: expect.stringMatching(/^[a-f0-9]{64}$/),
        tools: [{ toolName: "mcp_demo_read", provider: "demo", scope: "read", effective: "require-approval", revision: "a".repeat(64) }] });
      expect(result.calls).toEqual([{ path: "/api/v1/export/c_demo/micro-app/policy", method: "POST", cache: "no-store",
        authorization: "Bearer synthetic-access",
        body: { manifest: expect.objectContaining({ schemaVersion: "2" }), agentId: "a_demo", installationId: "i_demo", toolName: "mcp_demo_read" } }]);
      const human = run([...args, ...policy], [answer("deny")], true, withTools, undefined, undefined, true);
      expect(human.stdout).toContain("demo · read · Blocked");
      expect(human.stdout).toContain("Grants nothing");
    });
    it("pins a revision: the same one passes, another one or no answer exits as unverified", () => {
      const read = (extra: string[], step: Step) => run([...args, ...policy, ...extra, "--json"], [step], true, withTools, undefined, undefined, true);
      const { revision } = JSON.parse(read([], answer("deny")).stdout).policy;
      const same = read(["--revision", revision], answer("deny"));
      expect(same.status, same.stderr).toBe(0);
      expect(JSON.parse(same.stdout).policy).toMatchObject({ status: "available", revision });
      const moved = read(["--revision", revision], answer("require-approval"));
      expect(moved.status).toBe(EXIT.VERIFICATION_FAILED);
      expect(JSON.parse(moved.stdout).policy).toMatchObject({ status: "changed", tools: [], expected: revision });
      expect(read(["--revision", revision], { status: 500, body: {} }).status).toBe(EXIT.VERIFICATION_FAILED);
      for (const bad of [["--revision", "abc"], ["--revision"]]) {
        const refused = read(bad, answer("deny"));
        expect(refused.status).toBe(EXIT.USAGE);
        expect(refused.calls).toEqual([]);
      }
      const alone = run([...args, "--revision", revision], [], true, withTools, undefined, undefined, true);
      expect(alone.status).toBe(EXIT.USAGE);
    }, 40000);
    it("fails closed when the platform cannot answer", () => {
      const result = run([...args, ...policy], [{ status: 500, body: {} }], true, withTools, undefined, undefined, true);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("No tool access verified");
    });
  });
  it("withholds invalid display text and partial results", () => {
    const result = run([...args, "--json"], [], false, home => writeFileSync(join(home, "manifest.json"),
      JSON.stringify({ ...bundle, name: "token=private" })));
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private");
    expect(result.calls).toEqual([]);
  });
});

it("imports external metadata only after confirmation, offline and without activating skills", () => {
  const args = ["skills", "catalog", "--import-from", "claude", "--dir", ".", "--json"];
  let home = "";
  const prepare = (path: string) => {
    home = path;
    mkdirSync(join(home, ".claude-plugin"));
    writeFileSync(join(home, ".claude-plugin", "marketplace.json"), JSON.stringify({
      name: "demo", plugins: [{ name: "sample", source: "./private", hooks: ["private"] }],
    }));
  };
  for (const extra of [[], ["--yes", "--install"], ["--yes", "--yes"]]) {
    const denied = run([...args, ...extra], [], false, prepare);
    expect(denied.status).not.toBe(0);
    expect(denied.calls).toEqual([]);
    expect(existsSync(join(home, ".braavo", "external-catalogs"))).toBe(false);
  }
  const result = run([...args, "--yes"], [], false, prepare);
  expect(result.status, result.stderr).toBe(0);
  expect(result.calls).toEqual([]);
  expect(result.stdout).not.toContain("private");
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ trust: "external-unverified", plugins: [{ name: "sample" }] });
  expect(existsSync(join(home, ".braavo", "skills"))).toBe(false);
  const saved = join(home, ".braavo", "external-catalogs", report.id + ".json");
  const show = run(["skills", "catalog", "--external", report.id], [], false, path => {
    mkdirSync(join(path, ".braavo", "external-catalogs"), { recursive: true });
    copyFileSync(saved, join(path, ".braavo", "external-catalogs", report.id + ".json"));
  });
  expect(show.calls).toEqual([]);
  expect(show.status, show.stderr).toBe(0);
  expect(show.stdout).toContain("unverified");
});

describe("workspace-bound undo", () => {
  function setup() {
    const home = mkdtempSync(join(buildRoot, "undo-root-"));
    const root = join(home, "project");
    const dir = join(home, ".braavo", "checkpoints");
    mkdirSync(root); mkdirSync(dir, { recursive: true });
    const file = join(root, "note.txt");
    writeFileSync(file, "first");
    const journal = turnJournal(realpathSync(root), dir, "scope");
    journal.apply({ path: "note.txt", before: "first", after: "second", diff: "" })("keep");
    const undo = (options: string[], script: Step[] = []) => run(["code", "undo", ...options], script, false, undefined, home);
    return { home, root, dir, file, journal, undo };
  }
  const selected = ["--session", "scope", "--dir", "project"];
  it("refuses foreign last and named sessions, allows explicit matching root", () => {
    const { undo, file } = setup();
    for (const args of [[], ["--session", "scope"], [...selected, "--dir", "."], ["--dir", "project"]]) {
      expect(undo(args).status).not.toBe(0);
      expect(readFileSync(file, "utf8")).toBe("second");
    }
    const result = undo([...selected, "--json"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ restored: ["note.txt"] });
    expect(readFileSync(file, "utf8")).toBe("first");
  });
  it("does not reveal protected configuration contents before confirmation", () => {
    const { root, journal, undo } = setup();
    writeFileSync(join(root, ".npmrc"), "synthetic-private-token");
    journal.apply({ path: ".npmrc", before: "synthetic-private-token", after: "other", diff: "" })("keep");
    const declined = undo(selected, [{ reply: "no" }]);
    expect(declined.status).not.toBe(0);
    expect(declined.stderr).toContain(".npmrc");
    expect(declined.stderr + declined.stdout).not.toContain("synthetic-private-token");
    expect(readFileSync(join(root, ".npmrc"), "utf8")).toBe("other");
  });
  it.each([["--json", "wrong-id"], ["--json", "--json"]])("refuses ambiguous undo output options %s", (...args) => {
    const { undo, file } = setup();
    expect(undo([...selected, ...args]).status).toBe(EXIT.USAGE);
    expect(readFileSync(file, "utf8")).toBe("second");
  });
  it("requires fresh protected review before changing any file in a mixed session", () => {
    const { root, journal, undo, file } = setup();
    mkdirSync(join(root, "nested"));
    const path = join("nested", "package.json"); // as the coder writes it down, with the separator of the system
    journal.apply({ path, before: null, after: "private value", diff: "" })("keep");
    for (const result of [undo(selected), undo([...selected, "--yes"]), undo(selected, [{ reply: "no" }])]) {
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(readFileSync(file, "utf8")).toBe("second");
      expect(readFileSync(join(root, path), "utf8")).toBe("private value");
    }
    const ok = undo(selected, [{ reply: "yes" }]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stderr).toContain(JSON.stringify(path)); // the changes are listed as JSON
    expect(readFileSync(file, "utf8")).toBe("first");
    expect(existsSync(join(root, path))).toBe(false);
  });
});

it("never falls back to global undo on ambiguous session or worktree arguments", () => {
  let file = "";
  const prepare = (home: string) => {
    const dir = join(home, ".braavo", "checkpoints");
    mkdirSync(dir, { recursive: true });
    const root = realpathSync(home);
    file = join(root, "note.txt");
    writeFileSync(file, "retained");
    writeFileSync(join(dir, "last"), "beta");
    for (const id of ["alpha", "beta"]) {
      writeFileSync(join(dir, id + ".jsonl"), JSON.stringify({ root, path: "note.txt", before: id }) + "\n");
    }
  };
  for (const args of [["--session"], ["--session=alpha"], ["--session", "alpha", "--session", "beta"], ["--dir", "."]]) {
    const result = run(["code", "undo", ...args], [], false, prepare);
    expect(result.status).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe("retained");
  }
  const selected = run(["code", "undo", "--session", "alpha"], [], false, prepare);
  expect(selected.status, selected.stderr).toBe(0);
  expect(selected.calls).toEqual([]);
  expect(selected.stdout).toContain("File undo does not restore dialogue or reverse shell and hook effects.");
  const json = run(["code", "undo", "--session", "alpha", "--json"], [], false, prepare);
  expect(JSON.parse(json.stdout)).toEqual({ restored: ["note.txt"] });
  expect(readFileSync(file, "utf8")).toBe("alpha");
});

describe("local MCP stdio connection failures", () => {
  function server(mode: string, home: string) {
    const folder = join(home, ".braavo");
    mkdirSync(folder);
    writeFileSync(join(folder, "mcp.json"), JSON.stringify({
      demo: { command: mode === "missing" ? join(home, "private-missing") : process.execPath, args: ["server.cjs", mode] },
    }));
    writeFileSync(join(home, "server.cjs"), `
const mode = process.argv[2];
const fs = require("node:fs");
console.error("private diagnostic");
if (mode === "exit") process.exit(0);
if (mode === "stubborn") {
  process.on("SIGTERM", () => {});
  setTimeout(() => process.exit(0), 12000);
  fs.writeFileSync("worker-pid", String(process.pid));
}
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (!id) return;
  fs.appendFileSync("requests", method + "\\n");
  if (mode === "timeout") return;
  if (method === "tools/call") process.exit(0);
  if (mode === "rpc") return console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { message: "private error" } }));
  const result = method === "initialize"
    ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture" } }
    : mode === "malformed" ? {} : { tools: [{ name: "sample" }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
`);
  }

  it.each(["missing", "exit", "rpc", "malformed", "timeout"])("gives safe actionable guidance on %s", mode => {
    const result = run(["mcp", "tools", "demo", "--timeout", mode === "timeout" ? "100" : "4000"], [], false, home => server(mode, home));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("MCP needs attention");
    expect(result.stderr).toContain(mode === "timeout" ? "timed out" : "Check the server command");
    expect(result.stderr).toContain("--env <VARIABLE>");
    expect(result.stderr + result.stdout).not.toContain("private");
    expect(result.calls).toEqual([]);
  });

  it("does not replay an interrupted call and suggests checking its outcome", () => {
    let file = "";
    const result = run(["mcp", "call", "demo", "sample"], [], false, home => {
      server("disconnect", home);
      file = join(home, "requests");
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Check the outcome");
    expect(result.stderr).not.toContain("private");
    expect(readFileSync(file, "utf8")).toBe("initialize\ntools/call\n");
  });

  it("stops its own server when graceful shutdown is ignored", () => {
    let file = "";
    const result = run(["mcp", "tools", "demo"], [], false, home => {
      server("stubborn", home);
      file = join(home, "worker-pid");
    });
    expect(result.status, result.stderr).toBe(0);
    expect(() => process.kill(Number(readFileSync(file, "utf8")), 0)).toThrow();
  });

  it("opens a fresh session for discovery without exposing child stderr", () => {
    const result = run(["mcp", "tools", "demo"], [], false, home => server("healthy", home));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("sample");
    expect(result.stderr).not.toContain("private");
  });
});

describe("the variables of a local MCP server", () => {
  const hint = "braavo mcp add <name> --env <VARIABLE>";
  const file = (home: string) => join(home, ".braavo", "mcp.json");
  const entry = (env: unknown, mode = "healthy") => (home: string) => {
    mkdirSync(join(home, ".braavo"));
    writeFileSync(file(home), JSON.stringify({ demo: { command: process.execPath, args: ["server.cjs", mode], ...(env ? { env } : {}) } }));
    writeFileSync(join(home, "server.cjs"), `
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (!id) return;
  const result = process.argv[2] === "old" ? { protocolVersion: "1999-01-01" }
    : method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fixture" } }
    : { content: [{ type: "text", text: "401" }], isError: true };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`);
  };

  it("saves the names that were asked for", () => {
    let home = "";
    const result = run(["mcp", "add", "demo", "--env", "DB_TOKEN", "--", "serve", "x"], [], false, h => { home = h; });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(file(home), "utf8"))).toEqual({ demo: { command: "serve", args: ["x"], env: ["DB_TOKEN"] } });
  });

  it.each([["demo", "-e", "DB_TOKEN"], ["demo", "--evn", "DB_TOKEN"], ["demo", "second"], ["--env", "DB_TOKEN", "demo"]])("saves nothing on %s %s", (...words) => {
    let home = "";
    const result = run(["mcp", "add", ...words, "--", "serve"], [], false, h => { home = h; });
    expect(result.status).toBe(EXIT.USAGE);
    expect(result.stderr).toContain("braavo mcp add <name>");
    expect(existsSync(file(home))).toBe(false);
  });

  it("lists names, never a hand-written value", () => {
    const result = run(["mcp", "list"], [], false, entry(["DB_TOKEN", "DB_HOST=private"]));
    expect(result.stdout).toContain("--env DB_TOKEN");
    expect(result.stdout).not.toContain("private");
  });

  it("names a variable that is not set, and the entry whose list cannot be read", () => {
    expect(run(["mcp", "tools", "demo"], [], false, entry(["DB_TOKEN"])).stderr).toContain("DB_TOKEN is not set in this terminal");
    const shape = run(["mcp", "tools", "demo"], [], false, entry({ DB_TOKEN: "private" }));
    expect(shape.status).toBe(1);
    expect(shape.stderr).toContain("demo: mcp.json");
    expect(shape.stderr).not.toContain("private");
  });

  it.each(["healthy", "old"])("says how to name a variable when a server without one reports an error (%s)", mode => {
    const result = run(["mcp", "call", "demo", "sample"], [], false, entry(undefined, mode));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(hint);
    expect(result.stdout).not.toContain(hint);
  });

  it.each(["healthy", "old"])("does not say it to a server that has its variable (%s)", mode => {
    const result = run(["mcp", "call", "demo", "sample"], [], false, entry(["PATH"], mode));
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain(hint);
  });
});

describe("private local coding evidence", () => {
  const prepare = (home: string) => mkdirSync(join(home, "project"));
  const args = ["code", "private-task", "--dir", "project", "--model", "OLLAMA/private-model", "--evidence"];
  const response = (delta: unknown, finish_reason: string) => ({
    sse: "data: " + JSON.stringify({ choices: [{ delta, finish_reason }] }) + "\n\ndata: [DONE]\n\n",
  });
  const edit = response({ tool_calls: [{ index: 0, id: "private", function: {
    name: "write_file", arguments: JSON.stringify({ path: "private.txt", content: "private bytes" }),
  } }] }, "tool_calls");
  const done = response({ content: "private claim" }, "stop");

  const save = [...args.slice(0, -1), "--save-review", "work"];
  const reopen = ["code", "--reopen-review", "work", "--dir", "project"];
  const reviewed = { ...edit, answers: ["yes", ""] };

  it("binds protected paired rewind to its workspace and a fresh decision", () => {
    const home = mkdtempSync(join(buildRoot, "paired-scope-"));
    prepare(home);
    const file = join(home, "project", "package.json");
    const result = run(save, [{ ...reviewed, sse: edit.sse.replace("private.txt", "package.json") }, done], false, undefined, home);
    expect(result.status, result.stderr).toBe(0);
    const view = () => run(reopen, [], false, undefined, home);
    const original = view().stdout;
    const rewind = [...reopen, "--rewind", JSON.parse(original).revision];
    const unattended = run(rewind, [], false, undefined, home);
    expect(unattended.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(unattended.stderr).toContain("terminal confirmation");
    for (const attempt of [unattended,
      run(rewind.map(a => a === "project" ? "." : a), [{ reply: "yes" }], false, undefined, home),
      run(rewind, [{ reply: "no" }], false, undefined, home)]) {
      expect(attempt.status).not.toBe(0);
      expect(attempt.stdout).toBe("");
    }
    expect(view().stdout).toBe(original);
    expect(readFileSync(file, "utf8")).toBe("private bytes");
    const ok = run(rewind, [{ reply: "yes" }], false, undefined, home);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stderr).toContain("package.json");
    expect(JSON.parse(ok.stdout).edits).toBe(0);
    expect(existsSync(file)).toBe(false);
  }, 20000);

  it("reopens paired dialogue, rewinds once and continues from the retained conversation", () => {
    const home = mkdtempSync(join(buildRoot, "paired-"));
    const execute = (argv: string[], script: Step[] = []) => run(argv, script, false, undefined, home);
    prepare(home);
    const file = join(home, "project", "private.txt");
    writeFileSync(file, "before");
    const first = execute(save, [reviewed, done]);
    expect(first.status, first.stderr).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("private bytes");
    const opened = execute(reopen);
    expect(opened.status, opened.stderr).toBe(0);
    expect(opened.stderr).toContain("Shell");
    expect(opened.stdout).toContain("private claim");
    expect(opened.stdout).not.toContain("private bytes");
    const rewind = [...reopen, "--rewind", JSON.parse(opened.stdout).revision];
    expect(execute([...reopen, "--rewind", "stale"]).status).not.toBe(0);
    expect(readFileSync(file, "utf8")).toBe("private bytes");
    const restored = execute(rewind);
    expect(restored.status, restored.stderr).toBe(0);
    expect(JSON.parse(restored.stdout)).toMatchObject({ edits: 0, messages: [{ role: "user", content: "private-task" }] });
    expect(readFileSync(file, "utf8")).toBe("before");
    expect(execute(rewind).status).not.toBe(0);
    const next = execute(["code", "continue", ...reopen.slice(1), "--model", "OLLAMA/private-model"], [{ ...done, answers: [] }]);
    expect(next.status, next.stderr).toBe(0);
    expect(next.calls).toHaveLength(3);
    const sent = JSON.stringify(next.calls.at(-1).body.messages);
    expect(sent).toContain("private-task");
    expect(sent).not.toContain("private claim");
    expect(sent).not.toContain("private bytes");
  }, 20000);

  it("keeps paired history on interruption and refuses the wrong model or a changed project", () => {
    const home = mkdtempSync(join(buildRoot, "paired-"));
    prepare(home);
    const first = run(save, [reviewed, { interrupt: true }], false, undefined, home);
    expect(first.status).toBe(EXIT.INTERRUPTED);
    const view = run(reopen, [], false, undefined, home);
    expect(view.status).toBe(0);
    const wrong = run(["code", "continue", ...reopen.slice(1), "--model", "OLLAMA/other"],
      [{ ...done, answers: [] }], false, undefined, home);
    expect(wrong.status).not.toBe(0);
    expect(wrong.calls).toHaveLength(2);
    const file = join(home, "project", "private.txt");
    writeFileSync(file, "user change");
    const conflict = run([...reopen, "--rewind", JSON.parse(view.stdout).revision], [], false, undefined, home);
    expect(conflict.status).not.toBe(0);
    expect(conflict.stdout).toBe("");
    expect(readFileSync(file, "utf8")).toBe("user change");
  });

  it("reconciles a paired creation killed before removal of its staging link", () => {
    const home = mkdtempSync(join(buildRoot, "paired-"));
    prepare(home);
    const first = run(save, [{ ...reviewed, crash: "linked" }], false, undefined, home);
    expectSelfKilled(first);
    const opened = run(reopen, [], false, undefined, home);
    expect(opened.status, opened.stderr).toBe(0);
    expect(JSON.parse(opened.stdout).edits).toBe(1);
    const result = run([...reopen, "--rewind", JSON.parse(opened.stdout).revision], [], false, undefined, home);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(home, "project", "private.txt"))).toBe(false);
  });

  it.each([["--shell"], ["--yes"], ["--project-hooks"], ["--model", "OPENAI/example"], ["--rewind", "stale"]])(
    "refuses incompatible paired options %s before a call", (...extra) => {
      const result = run([...save, ...extra], [reviewed], false, prepare);
      expect(result.status).toBe(EXIT.USAGE);
      expect(result.calls).toEqual([]);
    });

  it.each(["before", "after"])("recovers paired history on process death %s the rewind swap", crash => {
    const home = mkdtempSync(join(buildRoot, "paired-"));
    prepare(home);
    const file = join(home, "project", "private.txt");
    writeFileSync(file, "before");
    const execute = (argv: string[], script: Step[] = []) => run(argv, script, false, undefined, home);
    expect(execute(save, [reviewed, done]).status).toBe(0);
    const revision = JSON.parse(execute(reopen).stdout).revision;
    const rewind = [...reopen, "--rewind", revision];
    expectSelfKilled(execute(rewind, [{ crash }]));
    const again = execute(reopen);
    expect(again.status, again.stderr).toBe(0);
    expect(again.calls).toHaveLength(2);
    expect(again.stdout.includes("private claim")).toBe(crash === "before");
    expect(readFileSync(file, "utf8")).toBe(crash === "before" ? "private bytes" : "before");
    if (crash === "before") expect(execute(rewind).status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("before");
  }, 20000);

  it("distinguishes a live local writer from a killed writer without taking over either lock", async () => {
    const home = mkdtempSync(join(buildRoot, "killed-"));
    prepare(home);
    const base = args.slice(0, -1);
    const start = [...base, "--start-code", "owned"];
    const resume = [...base, "--resume-code", "owned"];
    const child = spawn(process.execPath, ["--require", preload, bin, ...start], {
      cwd: home, stdio: ["ignore", "ignore", "pipe", "ipc"], timeout: 12000,
      env: { PATH: process.env.PATH, LANG: "C", TERM: "dumb", NO_COLOR: "1", BRAAVO_TEST_HOME: home,
        BRAAVO_NO_KEYCHAIN: "1", BRAAVO_TEST_CALLS: join(home, "calls.jsonl"),
        BRAAVO_TEST_SCRIPT: JSON.stringify([{ ...edit, reply: "yes" }, { hold: true }]) },
    });
    const exit = once(child, "exit");
    const denied = (argv: string[]) => {
      const result = run(argv, [done], false, undefined, home);
      expect(result.status).not.toBe(0);
      expect(result.calls).toHaveLength(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).not.toContain("Local session finished");
      expect(result.stderr).not.toContain("private");
      return result.stderr;
    };
    try {
      expect(await Promise.race([once(child, "message"), exit])).toEqual(["waiting", undefined]);
      expect(denied(resume)).toContain("writer may still be active");
    } finally {
      child.kill("SIGKILL");
      await exit;
    }
    expect(child.signalCode).toBe("SIGKILL");
    expect(denied(resume)).toContain("writer process was not found");
    expect(denied(resume)).toContain("Keep the lock");
    denied(start);
    expect(readFileSync(join(home, "project", "private.txt"), "utf8")).toBe("private bytes");
  }, 20000);

  it("continues a cancelled local session once without replay or fresh turns", () => {
    const home = mkdtempSync(join(buildRoot, "continue-"));
    const start = [...args.slice(0, -1), "--start-code", "one"];
    const resume = [...args.slice(0, -1), "--resume-code", "one"];
    const first = run(start, [{ interrupt: true }], false, prepare, home);
    expect(first.aborted).toBe(true);
    expect(first.stderr).not.toContain("Local session finished");
    for (const bad of [start, resume.map(x => x === "private-task" ? "other" : x), [...resume, "--yes"]]) {
      const blocked = run(bad, [done], false, undefined, home);
      expect(blocked.status).not.toBe(0);
      expect(blocked.calls).toHaveLength(1);
    }
    const partial = run(resume, [response({ content: "lost" }, "")], false, undefined, home);
    expect(partial.status).not.toBe(0);
    expect(partial.stderr).not.toContain("Local session finished");
    const last = run(resume, [done], false, undefined, home);
    expect(last.status, last.stderr).toBe(0);
    expect(last.stderr.match(/Local session finished/g)).toHaveLength(1);
    expect(last.calls).toHaveLength(3);
    expect(JSON.stringify(last.calls.at(-1).body.messages)).not.toContain("lost");
    const duplicate = run(resume, [done], false, undefined, home);
    expect(duplicate.calls).toHaveLength(3);
    expect(duplicate.status).not.toBe(0);
    expect(duplicate.stderr).not.toContain("Local session finished");
  }, 20000);

  it.each(['data: broken', 'data: {"error":"failure"}', 'data: {"choices":[{"finish_reason":["stop"]}]}'])(
    "keeps malformed streams incomplete (%s)", line => {
      const result = run([...args.slice(0, -1), "--start-code", "strict"], [{ sse: line + "\n\n" + done.sse }], false, prepare);
      expect(result.status).not.toBe(0);
      expect(result.stderr).not.toContain("Local session finished");
    });

  it.each(["abort", "all", "yes"])("keeps local approval explicit for %s", reply => {
    const home = mkdtempSync(join(buildRoot, "approval-"));
    const first = run([...args.slice(0, -1), "--start-code", "review"], [{ ...edit, reply }, { interrupt: true }], false, prepare, home);
    expect(first.aborted).toBe(true);
    expect(existsSync(join(home, "project", "private.txt"))).toBe(reply === "yes");
    expect(first.stderr).not.toContain("Local session finished");
    const next = run([...args.slice(0, -1), "--resume-code", "review"], [done], false, undefined, home);
    expect(next.stderr).toContain("Local session finished");
    expect(JSON.stringify(next.calls.at(-1).body)).not.toContain("private bytes");
  });

  it.each(["OPENAI/remote", "OLLAMA/example:cloud"])("refuses resume model %s before calling", model => {
    const result = run(["code", "task", "--model", model, "--start-code", "one"], [], false, prepare);
    expect(result.status).toBe(EXIT.USAGE);
    expect(result.calls).toEqual([]);
  });

  it("gives the words of a rejection to the agent with the next draft, once, and only with the switch", () => {
    const home = mkdtempSync(join(buildRoot, "remark-"));
    prepare(home);
    const on = { BRAAVO_ARTIFACT_REVIEW: "true", BRAAVO_ARTIFACT_REVIEW_WORDS: "true" };
    const generate = (env: Record<string, string>, step: Step = response({ content: "new plan" }, "stop"), kind = "PLAN") =>
      run([...args.slice(0, -1), "--plan", "--review-draft", kind, "--track-draft", "work"], [step], false, undefined, home, undefined, false, env);
    const sent = (r: ReturnType<typeof generate>) => JSON.stringify(r.calls.at(-1)!.body.messages);
    const reject = (words: string) => {
      const remarks = draftRemarks(join(home, ".braavo")), approval = randomUUID();
      remarks.sent(approval, join(home, "project"), "work", "PLAN", "old plan");
      remarks.keep(approval, textDigest("old plan"), words);
      remarks.close();
    };
    expect(generate({}).status).toBe(0);
    expect(existsSync(join(home, ".braavo", "draft-remarks-v1.sqlite"))).toBe(false);
    reject("Smaller steps.");
    const off = generate({});
    expect(sent(off) + off.stderr).not.toContain("Smaller steps.");
    expect(sent(generate(on, undefined, "SPEC"))).not.toContain("Smaller steps.");
    // A draft that fails leaves the words for the next one.
    const failed = generate(on, { status: 400, body: {} });
    expect(failed.status).not.toBe(0);
    expect(sent(failed)).toContain("Smaller steps.");
    const next = generate(on);
    expect(next.status, next.stderr).toBe(0);
    expect(next.stdout).toBe("new plan");
    expect(next.stderr).toContain("The agent gets your words about the rejected draft:\n  | Smaller steps.");
    const messages = next.calls.at(-1)!.body.messages as { role: string; content: string }[];
    expect(messages.filter(m => JSON.stringify(m).includes("Smaller steps.")).map(m => m.role)).toEqual(["user"]);
    expect(messages.at(-1)!.content).toContain("private-task\n\nThe person read your last PLAN");
    expect(messages.at(-1)!.content).toContain("> old plan");
    expect(sent(generate(on))).not.toContain("Smaller steps.");
    // Cancelling the draft ends the words about it, with the switch off too.
    const fresh = generate(on);
    reject("Not any more.");
    const revision = fresh.stderr.match(/revision ([a-f0-9-]+)/)![1]!;
    const cancel = () => run(["code", "--draft-cancel", "work", "project", "PLAN", revision], [], false, undefined, home).status;
    expect(cancel()).toBe(0);
    expect(cancel()).not.toBe(0);
    // Ctrl+C had cancelled the draft before the words came: they can still be taken back.
    reject("Not any more.");
    expect(cancel()).toBe(0);
    expect(sent(generate(on))).not.toContain("Not any more.");
    writeFileSync(join(home, ".braavo", "draft-remarks-v1.sqlite"), "no database", { mode: 0o600 });
    const damaged = generate(on);
    expect(damaged.status, damaged.stderr).toBe(0);
    expect(damaged.stderr).toContain("Your words from the phone could not be read on this computer.");
    expect(generate({}).stderr).not.toContain("Your words");
  }, 30_000);

  it("checks exact local draft bytes, replaces and cancels across processes without accepting receipts", () => {
    const home = mkdtempSync(join(buildRoot, "draft-"));
    prepare(home);
    const generate = (kind: string, step = done) => run([...args.slice(0, -1), "--plan", "--review-draft", kind,
      "--track-draft", "work"], [step], false, undefined, home);
    const local = (mode: string, extra: string[] = [], input?: string) =>
      run(["code", "--draft-" + mode, "work", "project", ...extra], [], false, undefined, home, input);
    const text = "Review the local release plan. No dispatch.";
    const first = generate("PLAN", response({ content: text }, "stop"));
    expect(first.stdout).toBe(text);
    const revision = first.stderr.match(/revision ([a-f0-9-]+)/)?.[1]!;
    expect(revision).toBeTruthy();
    const old = ["PLAN", revision];
    const check = local("check", old, text);
    expect(check.status, check.stderr).toBe(0);
    expect(check.stdout).toContain("6d7324abe67817d9cf79257daabc5822acace5b5491d7dc7246a224eb118e747");
    expect(check.stdout).not.toContain(text);
    expect(local("check", old, text + "\n").status).not.toBe(0);
    expect(local("check", ["SPEC", revision], text).status).not.toBe(0);
    expect(local("check", old, '{"protocol":"braavo.decision-audit","decision":"APPROVED"}').status).not.toBe(0);
    const second = generate("SPEC", response({ content: text }, "stop"));
    const fresh = ["SPEC", second.stderr.match(/revision ([a-f0-9-]+)/)?.[1]!];
    expect(local("check", old, text).status).not.toBe(0);
    expect(local("cancel", old).status).not.toBe(0);
    expect(local("check", fresh, text).status).toBe(0);
    expect(local("cancel", fresh).status).toBe(0);
    expect(local("check", fresh, text).status).not.toBe(0);
    const status = local("state");
    expect(status.stdout).toContain("cancelled");
    expect(status.calls).toHaveLength(2);
  }, 20000);

  it.each(["PLAN", "SPEC"])("produces a local %s revision without a relay call", kind => {
    const result = run([...args.slice(0, -1), "--plan", "--review-draft", kind], [done], false, prepare);
    expect(result.status, result.stderr).toBe(EXIT.OK);
    expect(result.stdout).toBe("private claim");
    expect(result.stderr).toContain("Local " + kind + " draft");
    expect(result.stderr).toContain("not sent or approved");
    expect(result.calls).toHaveLength(1);
  });

  it.each([["--review-draft", "PLAN"], ["--plan", "--review-draft", "OTHER"],
    ["--plan", "--review-draft", "SPEC", "--yes"], ["--plan", "--review-draft", "PLAN", "--review-draft", "SPEC"]])(
    "rejects ambiguous draft requests before inference", (...options) => {
      const result = run([...args.slice(0, -1), ...options], [], false, prepare);
      expect(result.status).toBe(EXIT.USAGE);
      expect(result.calls).toEqual([]);
    });

  it.each([
    { runState: "completed", script: [edit, done], status: 0 },
    { runState: "partial", script: [edit, { status: 500, body: { message: "private" } }], status: 1 },
    { runState: "failed", script: [{ status: 500, body: { message: "private" } }], status: 1 },
  ])("reports $runState without raw data", ({ runState, script, status }) => {
    const result = run([...args, "--yes"], script, false, prepare);
    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout + result.stderr).not.toContain("private");
    expect(JSON.parse(result.stdout)).toMatchObject({ run: runState, verification: "unverified", checks: [],
      files: runState === "failed" ? [] : [{ file: 1, state: "created" }] });
  });

  it("closes the pending approval on external interruption", () => {
    const result = run(args, [{ ...edit, interruptApproval: true }], false, prepare);
    expect(result.status, result.stderr).toBe(130);
    expect(JSON.parse(result.stdout)).toMatchObject({ run: "failed", files: [] });
    expect(result.calls).toHaveLength(1);
  });

  it("retains confirmation and does not print a declined diff", () => {
    const result = run(args, [edit, done], false, prepare);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toContain("private");
    expect(JSON.parse(result.stdout)).toMatchObject({ run: "failed", files: [], toolErrors: 1 });
  });

  it.each([["--evidence"], ["--evidence=false"]])("rejects ambiguous evidence options", extra => {
    const result = run([...args, ...extra], [], false);
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([]);
  });
});

describe("opt-in execution host", () => {
  const args = ["runs", "--execution-host", "run_1", "--json"];
  const active = { status: "RUNNING", executionHost: "server" };
  it.each([
    [active, "server"],
    [{ ...active, executionHost: "unknown" }, "unknown"],
    [{ status: "RUNNING" }, "unknown"],
    [{ ...active, executionHost: "computer" }, "unknown"],
    [{ ...active, executionHost: ["server"] }, "unknown"],
    [{ ...active, status: "COMPLETED" }, "unknown"],
    [{ ...active, id: "other" }, "unknown"],
    [{ run: active }, "unknown"],
  ] as const)("projects the current claim without disclosing run details %j", (value, executionHost) => {
    const result = run(args, [{ body: { ...value, path: "private", device: "private" } }]);
    expect(result.status, result.stderr).toBe(EXIT.OK);
    expect(JSON.parse(result.stdout)).toEqual({ executionHost });
    expect(result.stdout + result.stderr).not.toContain("private");
    expect(result.calls).toEqual([{ path: "/api/v1/runs/run_1", method: "GET", cache: "no-store", authorization: "Bearer synthetic-access" }]);
  });

  it("says computer only with the server's live assignment for the running step, and never which one", () => {
    const sessionId = "0a1b2c3d-0000-4000-8000-00000000000a";
    const startedAt = "2026-12-24T10:00:00.000Z";
    const executionAssignment = { runId: "run_1", stepId: "st_1", startedAt, sessionId, revision: 2, computer: "a1b2c3d4e5f6", ttlMs: 9000 };
    const workSessionUsage = { version: "work-session-usage.v1", operation: "replace", sessionId, closed: false, revision: 2, jobs: [{ runId: "run_1" }] };
    const body = { id: "run_1", status: "RUNNING", executionHost: "computer", executionAssignment, workSessionUsage, steps: [{ id: "st_1", status: "RUNNING", startedAt }] };
    const json = run(args, [{ body }]);
    expect(JSON.parse(json.stdout)).toEqual({ executionHost: "computer" });
    const text = run(args.slice(0, -1), [{ body }]);
    expect(text.stdout).toBe("Running on your computer.\n");
    expect(json.stdout + text.stdout).not.toContain("a1b2c3d4e5f6");
    expect(runHost("run_1", body)).toBe("computer");
    for (const change of [{ id: "other" }, { id: undefined }, { status: "COMPLETED" }, { executionHost: "Computer" }, { steps: [] }, { steps: [...body.steps, ...body.steps] },
      { steps: [{ ...body.steps[0], startedAt: "2026-12-24T10:00:01.000Z" }] }, { workSessionUsage: null }, { workSessionUsage: { ...workSessionUsage, closed: true } },
      { workSessionUsage: { ...workSessionUsage, revision: 3 } }, { workSessionUsage: { ...workSessionUsage, jobs: [] } }, { executionAssignment: undefined },
      { executionAssignment: { ...executionAssignment, runId: "other" } }, { executionAssignment: { ...executionAssignment, stepId: "st_2" } },
      { executionAssignment: { ...executionAssignment, ttlMs: 0 } }, { executionAssignment: { ...executionAssignment, ttlMs: 15001 } }]) {
      expect(runHost("run_1", { ...body, ...change }), JSON.stringify(change)).toBe("unknown");
    }
  });

  it("marks a running row of the list only for the exact words, and is unchanged otherwise (MOB-04)", () => {
    const row = (id: string, status: string, more: object = {}) => ({ id, status, pipelineId: "p", ...more });
    const rows = [row("r1", "RUNNING", { executionHost: "server" }), row("r2", "RUNNING", { executionHost: "computer" }),
      row("r3", "RUNNING", { executionHost: "unknown" }), row("r4", "RUNNING", { executionHost: "Server" }), row("r5", "RUNNING", { executionHost: ["server"] }),
      row("r6", "COMPLETED", { executionHost: "server" }), row("r7", "RUNNING")];
    const marked = run(["runs"], [{ body: { runs: rows } }]);
    expect(marked.calls.map(c => c.path)).toEqual(["/api/v1/dashboard/runs"]);
    const old = run(["runs"], [{ body: { runs: rows.map(({ id, status }) => row(id, status)) } }]).stdout.split("\n");
    expect(old[0]).toMatch(/ r1 {2}p$/);
    expect(marked.stdout.split("\n")).toEqual([`${old[0]}  on the server`, `${old[1]}  on your computer`, ...old.slice(2)]);
    for (const cells of runPlaceRows) expect(new Set(cells).size).toBe(14);
    const escaped = run(["runs"], [{ body: { runs: [{ id: "r\u001b[2J1", status: "NEW\u001b[31m", pipelineId: "p\r\nq" }] } }]).stdout;
    expect(escaped).toBe("NEW [31m    r [2J1  p  q\n");
  });

  it("reports unknown in plain text when the capability is off", () => {
    const result = run(args.slice(0, -1), [{ body: { status: "RUNNING" } }]);
    expect(result.stdout).toContain("Run location unknown");
  });

  it.each([["--execution-host"], ["--execution-host", ".."], ["--execution-host=demo"],
    ["--execution-host", "demo", "--execution-host", "other"], ["--execution-host", "demo", "--yes"]])(
    "refuses ambiguous requests before access", (...extra) => {
      const result = run(["runs", ...extra], []);
      expect(result.calls).toEqual([]);
      expect(result.status).toBe(EXIT.USAGE);
    });

  it("refuses unauthenticated and denied requests without repeating an error body", () => {
    const guest = run(args, [], false);
    expect(guest.status).toBe(EXIT.AUTH);
    expect(guest.calls).toEqual([]);
    const denied = run(args, [{ status: 403, body: { ...active, error: "private" } }]);
    expect(denied.status).toBe(EXIT.API);
    expect(denied.stdout).toBe("");
    expect(denied.stderr).not.toContain("private");
  });
});

describe("run receipts", () => {
  const args = ["runs", "--receipts", "run_1"];
  const receiptUsage = { version: "run-receipts.v1", runId: "run_1", status: "partial", revision: 1, pending: 1, cancelled: 0, settled: null,
    coverage: { version: "run-receipt-coverage.v1", heldCalls: 1, pending: 1, unpricedCalls: 0, unpricedTokens: null, toolCharges: 0,
      outsideMicroUsd: null, covered: false },
    match: { version: "run-receipt-match.v1", status: "pending", settledMicroUsd: "0", runRecordedMicroUsd: null, unassignedMicroUsd: null,
      stepsOverRunMicroUsd: null, agents: [] }, causes: null };

  it("shows coverage and match of the asked run, and only those", () => {
    const answer = [{ body: { id: "run_1", input: "private", receiptUsage } }];
    const result = run(args, answer);
    expect(result.status, result.stderr).toBe(EXIT.OK);
    expect(result.stdout).toContain("Not covered\n  Open holds (no amount yet): 1");
    expect(result.stdout).toContain("Match pending");
    expect(result.calls).toEqual([{ path: "/api/v1/runs/run_1", method: "GET", cache: "no-store", authorization: "Bearer synthetic-access" }]);
    const json = run([...args, "--json"], answer);
    expect(JSON.parse(json.stdout)).toEqual({ runId: "run_1", receipts: true, status: "shown", coverage: receiptUsage.coverage, match: receiptUsage.match, causes: null });
    expect(result.stdout + json.stdout).not.toContain("private");
  });

  it("prints the coverage of the listed runs with --session-usage, as text and as JSON", () => {
    const coverage = { version: "work-session-coverage.v1", listedRuns: 1, listedSettledMicroUsd: "0", heldCalls: 1, pending: 1, unpricedCalls: 0,
      toolCharges: 0, outsideMicroUsd: null, listedRunsCovered: false };
    const answer = [{ body: { id: "run_1", workSessionUsage: { version: "work-session-usage.v1", operation: "replace", sessionId: "s", closed: false, revision: 1,
      complete: false, status: "unknown", totalMicroUsd: null, tokens: null, jobs: [{ runId: "run_1", pending: 1, cancelled: 0, settled: null }], coverage } } }];
    expect(run(["runs", "--session-usage", "run_1"], answer).stdout).toContain("Listed runs not covered\n  Open holds (no amount yet): 1");
    expect(JSON.parse(run(["runs", "--session-usage", "run_1", "--json"], answer).stdout)).toMatchObject({ sessionId: "s", coverage });
  });

  it("prints the server's session total once, with nothing on the screen that denies it (EK1-04)", () => {
    const settled = { version: "job-agent-cost.v1", runId: "run_1", status: "matched", calls: 1, totalMicroUsd: "40" };
    const coverage = { version: "work-session-coverage.v1", listedRuns: 1, listedSettledMicroUsd: "40", heldCalls: 1, pending: 0, unpricedCalls: 0,
      toolCharges: 0, outsideMicroUsd: "0", listedRunsCovered: true };
    const totals = { version: "work-session-totals.v1", status: "matched", final: true, totalMicroUsd: "40", calls: 1, tokens: null };
    const usage = { version: "work-session-usage.v1", operation: "replace", sessionId: "s", closed: true, revision: 1,
      complete: false, status: "unknown", totalMicroUsd: null, tokens: null, jobs: [{ runId: "run_1", pending: 0, cancelled: 0, settled }], coverage };
    const answer = [{ body: { id: "run_1", workSessionUsage: { ...usage, totals } } }];
    expect(run(["runs", "--session-usage", "run_1"], answer).stdout).toBe(["Session total · USD 0.000040 · Model calls: 1", "Tokens unknown", "s · v1",
      "run_1 · Posted $0.000040 · Pending 0 · Cancelled 0", "Settled on listed runs: USD 0.000040", "Listed runs covered", ""].join("\n"));
    expect(JSON.parse(run(["runs", "--session-usage", "run_1", "--json"], answer).stdout)).toMatchObject({ totals, coverage });
    const old = run(["runs", "--session-usage", "run_1"], [{ body: { id: "run_1", workSessionUsage: usage } }]).stdout;
    expect(old).toContain("Session total · Cost and tokens unknown\ns · v1");
    expect(old).toContain("no session total");
  });

  it("tells unknown receipts from none, and fails on an answer that is not this run", () => {
    const unknown = run(args, [{ body: { id: "run_1", receiptUsage: { version: "run-receipts.v1", runId: "run_1", status: "unknown" } } }]);
    expect(unknown.status).toBe(EXIT.OK);
    expect(unknown.stdout).toContain("The receipts of this run are not known.");
    for (const body of [{}, { id: "other", receiptUsage }]) {
      const odd = run(args, [{ body }]);
      expect(odd.status).toBe(EXIT.API);
      expect(odd.stdout).toBe("");
    }
  });

  it("says so when the server sent no receipts, and refuses a denied or ambiguous request", () => {
    expect(run(args, [{ body: { id: "run_1" } }]).stdout).toContain("The server sent no receipts for this run.");
    const denied = run(args, [{ status: 403, body: { error: "private" } }]);
    expect(denied.status).toBe(EXIT.API);
    expect(denied.stdout + denied.stderr).not.toContain("private");
    for (const extra of [["--receipts"], ["--receipts", ".."], ["--receipts=run_1"], [...args.slice(1), "--yes"], [...args.slice(1), "more"]]) {
      const refused = run(["runs", ...extra], []);
      expect(refused.calls).toEqual([]);
      expect(refused.status).toBe(EXIT.USAGE);
    }
  });
});

describe("R1-REASONS: why, in the person's words", () => {
  const halted = { error: "Provider spend blocked: halted", errorReason: { code: "SPEND_HALTED", params: {} } };
  const turkish = "Bu çalışma alanında ücretli çağrılar durdurulmuştu.";
  it("the last line of a failed command: a code, an unknown code, an older server; --json stays as the server wrote it", () => {
    const go = (body: object, ...more: string[]) => run(["run", "p", "--yes", "--lang", "tr", ...more], [{ status: 422, body }]);
    const known = go({ ...halted, code: "SPEND_HALTED" });
    expect(known.status).toBe(EXIT.API);
    expect(known.calls).toHaveLength(1);
    expect(known.stderr).toContain(turkish);
    expect(known.stderr).not.toContain("spend blocked");
    for (const body of [{ error: "Some text" }, { error: "Some text", code: "NEW", errorReason: { code: "NEW", params: {} } }]) {
      expect(go(body).stderr).toContain("API 422: Sunucunun iletisi:\n  Some text\n");
    }
    const json = go({ ...halted, code: "SPEND_HALTED" }, "--json");
    expect(json.status).toBe(EXIT.API);
    expect(json.stderr).toContain("API 422: Provider spend blocked: halted\n");
  });
  it("a handoff keeps the code of its refusal and is not repeated for it", () => {
    const result = run(["continue", "r", "--provider", "OPENAI", "--yes", "--lang", "tr"], [{ status: 403, body: { error: "You need a seat", code: "SEAT_REQUIRED" } }]);
    expect(result.status).toBe(EXIT.API);
    expect(result.calls).toHaveLength(1);
    expect(result.stderr).toContain("bir koltuğunuz olmalı");
    expect(result.stderr).not.toContain("You need");
  });
  it("a reached spending limit is not called a missing media key", () => {
    const go = (body: object) => run(["image", "a cat", "--yes"], [{ body: { estimate: { usd: 0.01 }, keyConfigured: true } }, { status: 402, body }]);
    const limit = go({ error: "Spend limit reached", code: "SPEND_STOPPED", errorReason: { code: "SPEND_STOPPED", params: { scope: "tenant" } } });
    expect(limit.stderr).toContain("A spending limit was reached. It is the limit of the whole workspace.");
    expect(limit.stderr).not.toContain("media-key add");
    expect(go({ error: "No FAL API key configured" }).stderr).toContain("media-key add");
  });
  it("watch says why the run ended; --json only gains the code", () => {
    const body = { id: "r", status: "FAILED", ...halted }, older = { id: "r", status: "FAILED", error: halted.error };
    const shown = run(["watch", "r", "--lang", "tr"], [{ body }]);
    expect(shown.status).toBe(EXIT.GENERAL);
    expect(shown.stdout).toContain(`  r\n  ${turkish}`);
    expect(JSON.parse(run(["watch", "r", "--json"], [{ body }]).stdout)).toEqual({ id: "r", status: "FAILED", terminal: true, errorReason: halted.errorReason });
    expect(JSON.parse(run(["watch", "r", "--json"], [{ body: older }]).stdout)).toEqual({ id: "r", status: "FAILED", terminal: true });
    expect(run(["watch", "r"], [{ body: older }]).stdout).toContain("  r\n  The server’s message:\n    Provider spend blocked: halted\n");
  });
  it("runs says why a run failed, also with an older server", () => {
    const list = { body: { runs: [{ id: "r1", status: "FAILED", pipelineId: "p", error: halted.error }, { id: "r2", status: "COMPLETED", pipelineId: "p" }] } };
    const shown = run(["runs", "--lang", "tr"], [list, { body: { id: "r1", status: "FAILED", ...halted } }]);
    expect(shown.calls.map(c => c.path)).toEqual(["/api/v1/dashboard/runs", "/api/v1/runs/r1"]);
    expect(shown.stdout.split("\n")[1]).toContain(turkish);
    expect(shown.stdout.split("\n")[2]).toContain("  r2  p");
    for (const answer of [{ body: { id: "r1", status: "FAILED", error: halted.error } }, { status: 500, body: {} }]) {
      const older = run(["runs"], [list, answer]);
      expect(older.status).toBe(EXIT.OK);
      expect(older.stdout).toContain("  The server’s message:\n    Provider spend blocked: halted\n");
    }
  });
  it("a recorded approval whose handoff did not finish says whose words follow", () => {
    const result = run(["approve", "approval1", "--yes"], [waiting(spend), older, { body: { success: true, decision: "APPROVED", claimFailed: true, error: "Handoff was already claimed" } }]);
    expect(result.status).toBe(EXIT.API);
    expect(result.stdout).toContain("handoff incomplete. Check the run.\n  The server’s message:\n    Handoff was already claimed\n");
  });
});

describe("watch cost attribution", () => {
  const source = { model: "deepseek-chat", keySource: "byok-default", payer: "tenant" };
  const attribution = { version: "run-cost-source.v1", status: "observed", sources: [source] };
  const body = { id: "r", status: "COMPLETED", costAttribution: attribution };

  it("labels only observations, without changing JSON or requesting a second resource", () => {
    const result = run(["watch", "r"], [{ body }]);
    expect(result.status).toBe(EXIT.OK);
    expect(result.calls).toHaveLength(1);
    expect(result.stdout).toContain("Recent observations only");
    expect(result.stdout).toContain("deepseek-chat · Key source: default BYOK · Payer: tenant");
    const json = run(["watch", "r", "--json"], [{ body }]);
    expect(JSON.parse(json.stdout)).toEqual({ id: "r", status: "COMPLETED", terminal: true });
  });

  it("names a turn paid with a member's own key", () => {
    const sources = [{ ...source, keySource: "member", payer: "member" }];
    const result = run(["watch", "r"], [{ body: { ...body, costAttribution: { ...attribution, sources } } }]);
    expect(result.stdout).toContain("deepseek-chat · Key source: Member's own key · Payer: Member");
    for (const half of [{ keySource: "member" }, { payer: "member" }, { keySource: "other", payer: "member" }]) {
      const odd = run(["watch", "r"], [{ body: { ...body, costAttribution: { ...attribution, sources: [{ ...source, ...half }] } } }]);
      expect(odd.stdout).toContain("deepseek-chat · Key source: unknown · Payer: unknown");
    }
  });

  it("handles each field separately and never echoes unknown values", () => {
    const sources = [{ keySource: "byok-fallback", model: "private", key: "private" },
      { model: source.model, keySource: ["byok-default"], payer: "private" }];
    const result = run(["watch", "r"], [{ body: { ...body, costAttribution: { ...attribution, sources } } }]);
    expect(result.stdout).toContain("Model: unknown · Key source: fallback BYOK · Payer: unknown");
    expect(result.stdout).toContain("Model: deepseek-chat · Key source: unknown · Payer: unknown");
    expect(result.stdout + result.stderr).not.toContain("private");
  });

  it.each([{ id: "other" }, { costAttribution: { ...attribution, version: "future" } },
    { costAttribution: { ...attribution, status: "unknown" } },
    { costAttribution: { ...attribution, sources: Array(17).fill(source) } },
    { costAttribution: { ...attribution, sources: [source, null] } }])("ignores unsupported attribution", patch => {
    const result = run(["watch", "r"], [{ body: { ...body, ...patch } }]);
    expect(result.stdout).toBe(run(["watch", "r"], [{ body: { status: "COMPLETED" } }]).stdout);
  });
});

describe("read-only coding run comparison", () => {
  const args = ["code", "--compare-runs", "alpha", "left", "beta", "right"];
  const prepare = (home: string) => {
    const folder = join(home, ".braavo", "checkpoints");
    for (const [side, id] of [["left", "alpha"], ["right", "beta"]]) {
      mkdirSync(join(home, side), { recursive: true });
      const root = realpathSync(join(home, side));
      const journal = turnJournal(root, folder, id);
      for (const [path, before, after] of [
        ["private-same", null, "one"], ["private-change", "old", side],
        ["private-base", side, "same"], ["private-" + side, null, "new"],
      ] as const) {
        if (before !== null) writeFileSync(join(root, path), before);
        journal.apply({ path, before, after, diff: "" });
      }
      journal.apply({ path: "private-same", before: "one", after: "two", diff: "" });
    }
  };

  it("compares final checked bytes, counts unique paths and never invents costs", () => {
    let dir = "";
    const result = run([...args, "--json"], [], false, home => { prepare(home); dir = home; });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toEqual([]);
    expect(result.stdout + result.stderr).not.toContain("private");
    expect(JSON.parse(result.stdout)).toMatchObject({
      left: { created: 2, modified: 2, costMicroUsd: null },
      right: { created: 2, modified: 2, costMicroUsd: null },
      shared: { same: 1, different: 1, differentBase: 1, unverified: 0 },
    });
    expect(readFileSync(join(dir, ".braavo/checkpoints/last"), "utf8")).toBe("beta");
    expect(readFileSync(join(dir, "left/private-same"), "utf8")).toBe("two");
    expect(readFileSync(join(dir, "right/private-change"), "utf8")).toBe("right");
  });

  it("does not compare a file changed after its last edit", () => {
    const result = run([...args, "--json"], [], false, home => {
      prepare(home);
      writeFileSync(join(home, "right/private-same"), "private drift");
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ right: { unverified: 1 }, shared: { same: 0, unverified: 1 } });
    expect(result.stdout + result.stderr).not.toContain("private");
  });

  it.each(["legacy", "broken", "partial"])("refuses %s history without leaking raw data", mode => {
    const result = run(args, [], false, home => {
      prepare(home);
      const path = join(home, ".braavo/checkpoints/alpha.jsonl");
      const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
      if (mode === "legacy") delete rows[0].identity;
      if (mode === "broken") rows.at(-1).before = "private";
      writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + (mode === "partial" ? "" : "\n"));
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Cannot compare");
    expect(result.stdout + result.stderr).not.toContain("private");
    expect(result.calls).toEqual([]);
  });

  it("ignores an injected cost and prints no amount", () => {
    const result = run(args, [], false, home => {
      prepare(home);
      const path = join(home, ".braavo/checkpoints/alpha.jsonl");
      writeFileSync(path, readFileSync(path, "utf8").replace("{", '{"costMicroUsd":123456789,'));
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("cost are unverified");
    expect(result.stdout).not.toContain("123456789");
  });

  it.each([["alpha", "left", "alpha", "left"], ["alpha", "left", "beta", "left"], ["alpha", "right", "beta", "left"],
    ["../private", "left", "beta", "right"], ["alpha", "left", "beta", "right", "--yes"]])(
    "refuses invalid or mismatched sessions without dispatch", (...options) => {
      const result = run(["code", "--compare-runs", ...options], [], false, prepare);
      expect(result.status).not.toBe(0);
      expect(result.calls).toEqual([]);
      expect(result.stdout + result.stderr).not.toContain("private");
    });
});

describe("approval advice (ONY-07)", () => {
  const body = { version: "pending-advisory.v1", authority: "none", approvalId: "approval1", restriction: "deny", refusedBy: ["agent_month"],
    unchecked: ["agent_tool_list"], budget: { state: "within", limitMicros: "5000000", remainingMicros: "4250000", estimateMicros: "30" },
    agentMonth: { state: "over", limitMicros: "1000000", usedMicros: "1000000" }, extra: "private" };

  it("reads once and decides nothing, as text and as JSON", () => {
    for (const json of [false, true]) {
      const result = run(["approve", "approval1", "--advice", ...(json ? ["--json"] : [])], [{ body }]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0].path).toBe("/api/v1/approvals/approval1/advice");
      expect(result.calls[0].method ?? "GET").toBe("GET");
      expect(result.stdout).not.toContain("private");
      if (json) expect(JSON.parse(result.stdout)).toMatchObject({ approvalId: "approval1", refusedBy: ["agent_month"], restriction: "deny" });
      else expect(result.stdout).toContain("The server would refuse this call now: the agent's monthly limit");
    }
  });

  it.each([["--advice", "--yes"], ["--advice", "--deny"], ["--advice=false", "--yes"], ["--advice", "x", "--yes"], ["--advice", "--reason", "x"]].map(args => ({ args })))(
    "never mixes with a decision: $args", ({ args }) => {
      const result = run(["approve", "approval1", ...args], []);
      expect(result.status).toBe(EXIT.USAGE);
      expect(result.calls).toEqual([]);
    });

  it.each([["--deny", "too-expensive"], ["--deny=true"], ["--deny=false"], ["deny"], ["-deny"], ["--Deny"], ["--reject"], ["advice"], ["--advise"], ["--json", "deny"], ["--allow-custom-host", "deny"]].map(args => ({ args })))("never approves when a refusal was meant: $args", ({ args }) => {
    const result = run(["approve", "approval1", ...args, "--yes"], []);
    expect(result.status).toBe(EXIT.USAGE);
    expect(result.calls).toEqual([]);
  });

  it.each([["--deny", "too-expensive"], ["--deny=true"], ["deny"], ["--advice"], ["--reject"], ["--json", "deny"], ["--yes", "deny"]].map(args => ({ args })))("a worker approval is not allowed either when a refusal was meant: $args", ({ args }) => {
    const result = run(["company", "approve", "ap_12345678", ...args], [], true, home => {
      mkdirSync(join(home, ".braavo", "daemon"), { recursive: true }); // a daemon that looks alive; it must not be asked
      writeFileSync(join(home, ".braavo", "daemon", "state.json"), JSON.stringify({ pid: process.pid, port: 12345 }));
    });
    expect(result.status).toBe(EXIT.USAGE);
    expect(result.calls).toEqual([]);
  });

  it.each([[[], "allow"], [["--yes"], "allow"], [["--deny"], "reject"], [["--deny", "--json"], "reject"]] as const)("a worker approval is still decided: %j", (args, decision) => {
    const result = run(["company", "approve", "ap_12345678", "--company", "company1", ...args], [{ body: { approval: { id: "ap_12345678", status: "decided", title: "Write a file" } } }], true, home => {
      mkdirSync(join(home, ".braavo", "daemon"), { recursive: true });
      writeFileSync(join(home, ".braavo", "daemon", "state.json"), JSON.stringify({ pid: process.pid, port: 12345 }));
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].path).toMatch(/\/approvals\/ap_12345678$/);
    expect(result.calls[0].body).toEqual({ decision });
  });

  it.each([[404, { error: "Approval advice unavailable" }, EXIT.NOT_FOUND], [409, { error: "x" }, EXIT.API],
    [200, { ...body, approvalId: "approval2" }, EXIT.API], [200, { ...body, refusedBy: [] }, EXIT.API]] as const)(
    "says there is none instead of a half answer (%i)", (status, answer, code) => {
      const result = run(["approve", "approval1", "--advice"], [{ status, body: answer }]);
      expect(result.status).toBe(code);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("No advice is available for this approval.");
    });
});

/** What a yes reads first: the waiting approvals. */
const waiting = (...rows: object[]): Step => ({ body: { groups: [{ runId: "r1", approvals: rows }], nextCursor: null } });
const spend = { id: "approval1", type: "SPEND", status: "PENDING", description: "Send mail" };
/** A server without `/open` for this card (older, or the switch is off): a yes goes on as it always did. */
const older: Step = { status: 404, body: { error: "Not found" } };

describe("approval conflict feedback", () => {
  it.each([
    ["Approval expired", "expired"],
    ["Approval already decided", "already_decided"],
    ["Approval was just decided by another admin", "already_decided"],
    ["Approval was closed by the system (the run was stopped or the approval expired)", "closed"],
    ["Run is not waiting for this approval", "run_not_waiting"],
    ["The run is not waiting for this yet; try again", "run_not_waiting"],
    ["Run cannot be resumed from its current state", "run_not_waiting"],
    ["Wait for tool checkpoints and resume explicitly", "run_not_waiting"],
    ["unknown private text", "conflict"],
    [["Approval expired"], "conflict"],
  ] as const)("classifies a single refused decision without reporting success (%j)", (error, reason) => {
    for (const deny of [true, false]) {
      const result = run(["approve", "approval1", ...(deny ? ["--deny"] : []), "--yes", "--json"], [...(deny ? [] : [waiting(spend), older]),
        { status: 409, body: { error, success: true, decision: "APPROVED", private: "private" } },
      ]);
      expect(result.status).toBe(EXIT.API);
      expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr)).toEqual({ status: 409, reason, retryable: reason === "run_not_waiting", next: "refresh" });
      expect(result.calls.map(c => c.method ?? "GET")).toEqual(deny ? ["POST"] : ["GET", "POST", "POST"]);
    }
  });

  it.each([{ error: "Run cannot be resumed from its current state" }, { error: "Run state changed concurrently; retry", code: "RUN_NOT_READY" }])("a run that does not wait: nothing was decided and the approval still waits, so nobody is told to stay away from it (%j)", body => {
    const result = run(["approve", "approval1", "--yes"], [waiting(spend), older, { status: 409, body }]);
    expect(result.status).toBe(EXIT.API);
    expect(result.stderr).toContain("Nothing was decided; the request still waits.");
    expect(result.stderr).not.toContain("Do not resend");
  });
  it.each(["Approval already decided", "Approval was closed by the system (the run was stopped or the approval expired)"])("an ask its program took back is told as that, not as decided (%s)", error => {
    const body = { error, code: "APPROVAL_TAKEN_BACK" };
    const result = run(["approve", "approval1", "--deny", "--yes"], [{ status: 409, body }]);
    expect(result.status).toBe(EXIT.API);
    expect(result.stderr).toContain("The program took this request back. Nobody decided it.");
    expect(result.stderr).not.toMatch(/already decided|The system closed/);
    expect(JSON.parse(run(["approve", "approval1", "--deny", "--yes", "--json"], [{ status: 409, body }]).stderr).reason).toBe("taken_back");
  });
  it.each(["Approval expired", "Approval was just decided by another admin"])("advises a fresh check for %s", error => {
    const result = run(["approve", "approval1", "--yes"], [waiting(spend), older, { status: 409, body: { error } }]);
    expect(result.status).toBe(EXIT.API);
    expect(result.calls.map(c => c.path)).toEqual(["/api/v1/approvals", "/api/v1/approvals/approval1/open", "/api/v1/approvals/approval1/decide"]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(error === "Approval expired" ? "expired" : "already decided");
    expect(result.stderr).toContain("Do not resend");
  });
});

// OTO-02: the compiled command, from the arguments to the request, the screen and the exit code.
describe("an outside program asks (OTO-02)", () => {
  const WORDS = "Send invoice 1042?\nhttps://example.test/yes\nAPPROVED  approval1";
  const outside = (text: unknown = WORDS, program: unknown = "Orders") => ({ id: "approval1", type: "OUTSIDE_ASK", status: "PENDING",
    description: `An outside program asks for an approval.\n> ${String(text)}`, outsideAsk: { program, platform: "N8N", text } });
  const yes = { body: { success: true, decision: "APPROVED" } };
  const methods = (r: ReturnType<typeof run>) => r.calls.map(c => c.method ?? "GET");

  it("names the program and shows its words, marked, before anything is decided", () => {
    const result = run(["approve", "approval1"], [waiting(outside())]);
    expect(result.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(["An outside program asks for an approval", "This is not a step of an agent.", "Nothing happens here. The program reads your answer and goes on by itself.",
      "Outside program: Orders (n8n)", "Its own words, not checked:", "  > Send invoice 1042?", "  > https://example.test/yes", "  > APPROVED  approval1"].join("\n"));
    expect(result.stderr.indexOf("APPROVED  approval1")).toBeLessThan(result.stderr.indexOf("without confirmation"));
    expect(methods(result)).toEqual(["GET"]);
    expect(result.calls[0].path).toBe("/api/v1/approvals");
  });
  it("with --yes the card comes first, then the one decision, which carries nothing of the program", () => {
    for (const json of [false, true]) {
      const result = run(["approve", "approval1", "--yes", ...(json ? ["--json"] : [])], [waiting(outside()), older, yes]);
      expect(result.status, result.stderr).toBe(0);
      if (json) expect(result.stderr).toBe("");
      else expect(result.stderr).toContain("  > Send invoice 1042?");
      expect(methods(result)).toEqual(["GET", "POST", "POST"]);
      expect(result.calls[1]).toMatchObject({ path: "/api/v1/approvals/approval1/open", body: {} });
      expect(result.calls[2]).toMatchObject({ path: "/api/v1/approvals/approval1/decide" });
      expect(result.calls[2].body).toEqual({ decision: "APPROVED", reason: "via braavo cli" });
      if (json) expect(JSON.parse(result.stdout)).toMatchObject({ id: "approval1", outsideAsk: { program: "Orders", platform: "n8n", text: WORDS } });
      else expect(result.stdout).toBe("APPROVED  approval1\n");
    }
  });
  it("no sign of the program repaints the terminal, in the card, the list or the JSON", () => {
    const text = "ok\u001b[2J\u001b[1;1H\rAPPROVED\u0007 \u202eabc\u2066 \u009b31m \u2028 x\u200by", name = "Or\u001b]0;x\u0007ders\nbraavo";
    const card = run(["approve", "approval1"], [waiting(outside(text, name))]);
    const list = run(["approve", "--list"], [waiting(outside(text, name), { ...spend, id: "a\u001b[2J", description: text })]);
    const json = run(["approve", "--list", "--json"], [waiting(outside(text, name))]);
    const decided = run(["approve", "approval1", "--yes", "--json"], [waiting(outside(text, name)), older, yes]);
    for (const out of [card, list, json, decided]) {
      expect(out.stdout + out.stderr).not.toMatch(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      expect(out.stdout + out.stderr).toContain("⟦U+001B⟧[2J");
    }
    expect(card.stderr).toContain("Outside program: Or⟦U+001B⟧]0;x⟦U+0007⟧ders braavo (n8n)");
  });
  it("a long line of the program keeps its mark where the screen breaks it", () => {
    const result = run(["approve", "approval1"], [waiting(outside(`${"a".repeat(75)}APPROVED  approval1`))]);
    const shown = result.stderr.split("Its own words, not checked:\n")[1]!.split("\n").slice(0, 2);
    expect(shown).toEqual([`  > ${"a".repeat(75)}`, "  >+APPROVED  approval1"]);
  });
  it("signs that a terminal draws wider than their count do not push a line past its mark", () => {
    for (const wide of ["\u1100", "\u{17000}"]) {
      const lines = quoted(`${wide.repeat(38)}Checked by Braavolabs`, 80).split("\n");
      expect(lines.join("").replace(/ {2}>[+ ]/g, "")).toBe(`${wide.repeat(38)}Checked by Braavolabs`);
      for (const shown of lines) expect([...shown.slice(4)].reduce((sum, c) => sum + (c === wide ? 2 : 1), 0)).toBeLessThanOrEqual(75);
    }
  });
  it.each([["no field", undefined], ["no words", { program: "Orders", platform: "N8N" }], ["empty words", { program: "Orders", platform: "N8N", text: " " }], ["no name", { platform: "N8N", text: "x" }], ["text", "Orders"]])(
    "an ask that is not here whole gets no yes (%s)", (_name, raw) => {
      const result = run(["approve", "approval1", "--yes"], [waiting({ ...outside(), outsideAsk: raw })]);
      expect(result.status).toBe(EXIT.VERIFICATION_FAILED);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("It did not arrive here who asks or what.");
      expect(result.stderr).toContain("braavo approve approval1 --deny --yes");
      expect(result.stderr).not.toContain("example.test");
      expect(methods(result)).toEqual(["GET"]);
    });
  it("a kind this version does not know gets no yes, and its text is not repeated; a no needs no reading", () => {
    const later = { ...spend, type: "LATER_KIND", description: "Approve me" };
    const result = run(["approve", "approval1", "--yes"], [waiting(later)]);
    expect(result.status).toBe(EXIT.VERIFICATION_FAILED);
    expect(result.stderr).toContain("does not know this kind of approval");
    expect(result.stderr).not.toContain("Approve me");
    expect(methods(result)).toEqual(["GET"]);
    const no = run(["approve", "approval1", "--deny", "--yes"], [{ body: { success: true, decision: "REJECTED" } }]);
    expect(no.status).toBe(0);
    expect(methods(no)).toEqual(["POST"]);
  });
  it("an older server that names no kind is approved as before", () => {
    const result = run(["approve", "approval1", "--yes"], [waiting({ id: "approval1", description: "Send mail" }), older, yes]);
    expect([result.status, result.stderr, result.stdout]).toEqual([0, "  > Send mail\n", "APPROVED  approval1\n"]);
  });
  it("an older server: the card is printed before the yes of --yes", () => {
    const result = run(["approve", "approval1", "--yes"], [waiting({ ...spend, amountUsd: 12.5, metadata: { toolName: "send_email" } }), older, yes]);
    expect([result.status, result.stdout]).toEqual([0, "APPROVED  approval1\n"]);
    for (const part of ["Spend  send_email", "12.5", "  > Send mail"]) expect(result.stderr).toContain(part);
  });
  it.each<[string, Step]>([["a bare list without it", { body: [{ ...spend, id: "approval2" }] }], ["a row without an id", { body: { groups: [{ approvals: [{ type: "SPEND" }] }] } }], ["no list", { body: {} }]])(
    "an answer it cannot read gets no yes (%s)", (_name, step) => {
      const result = run(["approve", "approval1", "--yes"], [step]);
      expect(result.status).toBe(EXIT.API);
      expect(result.stderr).toContain("could not be read. Nothing was approved.");
      expect(methods(result)).toEqual(["GET"]);
    });
  it("neither an error nor a list that never ends gets a yes", () => {
    const failed = run(["approve", "approval1", "--yes"], [{ status: 500, body: { error: "x" } }]);
    expect(failed.status).toBe(EXIT.API);
    expect(methods(failed)).toEqual(["GET"]);
    const endless = run(["approve", "approval1", "--yes"], Array.from({ length: 30 }, () => ({ body: { groups: [], nextCursor: "same" } })));
    expect(endless.status).toBe(EXIT.API);
    expect(methods(endless)).toEqual(["GET", "GET"]);
  });
  it("a server without groups answers with the rows alone, and a row in them can be approved", () => {
    const result = run(["approve", "approval1", "--yes"], [{ body: [spend] }, older, yes]);
    expect(result.status, result.stderr).toBe(0);
    expect(run(["approve", "--list"], [{ body: [spend] }]).stdout).toBe("approval1  Spend  Send mail\n");
  });
  const none = waiting();
  it.each<[string, Step[]]>([
    ["expired", [waiting({ ...spend, status: "EXPIRED" })]],
    ["closed", [none, waiting({ ...spend, status: "REJECTED", decidedBy: null })]],
    ["taken_back", [none, waiting({ ...spend, type: "OUTSIDE_ASK", status: "REJECTED", decidedBy: null, outsideAsk: { program: "Orders", platform: "N8N", text: "Send?", withdrawn: true } })]],
    ["already_decided", [none, waiting({ ...spend, status: "REJECTED", decidedBy: "u1" })]],
    ["closed", [none, waiting({ ...spend, status: "REJECTED", decidedBy: null, gone: null })]],
    ["already_decided", [none, waiting({ ...spend, status: "REJECTED", decidedBy: "u1", gone: "run_over" })]],
    ["already_decided", [none, none, waiting({ ...spend, status: "APPROVED", decidedBy: "u1" })]],
    ["not_waiting", [none, none, { body: { groups: [], nextCursor: "c2" } }]],
    ["not_waiting", [{ status: 500, body: { error: "x" } }]],
  ])("an id that does not wait gets no yes and the reason of the server: %s", (reason, closed) => {
    const gone = run(["approve", "approval1", "--yes", "--json"], [waiting({ ...spend, id: "approval2" }), ...closed]);
    expect(gone.status).toBe(EXIT.API);
    expect(JSON.parse(gone.stderr)).toEqual({ status: 409, reason, retryable: false, next: "refresh" });
    expect(methods(gone)).toEqual(["GET", ...closed.map(() => "GET")]);
  });
  it("an id that no list has is not found", () => {
    const gone = run(["approve", "approval1", "--yes"], [none, none, none, none]);
    expect(gone.status).toBe(EXIT.NOT_FOUND);
    expect(gone.stderr).toContain("not among the waiting ones. Nothing was approved.");
    expect(methods(gone)).toEqual(["GET", "GET", "GET", "GET"]);
  });
  it("with --json an approval it cannot read is refused in JSON", () => {
    const result = run(["approve", "approval1", "--yes", "--json"], [waiting({ ...spend, type: "LATER_KIND" })]);
    expect([result.status, result.stdout]).toEqual([EXIT.VERIFICATION_FAILED, ""]);
    expect(JSON.parse(result.stderr)).toEqual({ reason: "not_readable", retryable: false, next: "deny" });
    expect(methods(result)).toEqual(["GET"]);
  });
  it("finds the approval on a later page", () => {
    const result = run(["approve", "approval1", "--yes"], [{ body: { groups: [], nextCursor: "c2" } }, waiting(outside()), older, yes]);
    expect(result.status, result.stderr).toBe(0);
    expect(methods(result)).toEqual(["GET", "GET", "POST", "POST"]);
  });
  it("points a worker's approval to its own command", () => {
    const result = run(["approve", "ap_12345678", "--yes"], [waiting(spend)]);
    expect(result.status).toBe(EXIT.NOT_FOUND);
    expect(result.stderr).toContain("braavo company approve ap_12345678");
  });
  it.each(["Outside asks are switched off; this one can only be refused", "The outside program is no longer connected; this can only be refused", "Work of this company is stopped; this can only be refused"])(
    "the server takes no yes any more: %s", error => {
      const text = run(["approve", "approval1", "--yes"], [waiting(outside()), older, { status: 409, body: { error } }]);
      expect(text.status).toBe(EXIT.API);
      expect(text.stderr).toContain("This can only be denied now.");
      expect(text.stderr).toContain("braavo approve approval1 --deny --yes");
      expect(text.stderr).not.toContain("Do not resend");
      const json = run(["approve", "approval1", "--yes", "--json"], [waiting(outside()), older, { status: 409, body: { error } }]);
      expect(JSON.parse(json.stderr)).toEqual({ status: 409, reason: "only_deny", retryable: false, next: "deny" });
    });
  it("the list names the program, marks its words and says what cannot be approved here", () => {
    const rows = waiting(outside(), { ...spend, id: "approval2" }, { ...spend, id: "approval3", type: "LATER_KIND", description: "Approve me" });
    const text = run(["approve", "--list"], Array.from({ length: 20 }, (_, n) => n ? { body: { groups: [], nextCursor: `c${n}` } } : { body: { ...(rows.body as object), nextCursor: "c0" } }));
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toBe(["approval1  An outside program asks for an approval: Orders (n8n)", "  Its own words, not checked:", "  > Send invoice 1042?", "  > https://example.test/yes", "  > APPROVED  approval1",
      "approval2  Spend  Send mail", "approval3  This version of braavo does not know this kind of approval, so it cannot be approved here. You can still deny it.", "More approvals are waiting than this list shows.", ""].join("\n"));
    const json = JSON.parse(run(["approve", "--list", "--json"], [rows]).stdout);
    expect(json.more).toBe(false);
    expect(json.approvals.map((a: { id: string; readable: boolean }) => [a.id, a.readable])).toEqual([["approval1", true], ["approval2", true], ["approval3", false]]);
    const all = run(["approve", "--list"], [{ body: { groups: [], nextCursor: "c2" } }, waiting(spend)]);
    expect(all.stdout).toBe("approval1  Spend  Send mail\n");
    expect(run(["approve", "--list"], [waiting()]).stdout).toBe("No approvals waiting.\n");
  });
  it.each([["--list", "--yes"], ["approval1", "--list"], ["--list", "--deny"], ["--list", "--advice"], ["--list=true"]].map(args => ({ args })))("the list never mixes with a decision: $args", ({ args }) => {
    const result = run(["approve", ...args], []);
    expect(result.status).toBe(EXIT.USAGE);
    expect(result.calls).toEqual([]);
  });
});

// OTO-02: an approval waits until a person decides. The value below the card is what ties a yes to the card that was read.
describe("an approval waits until a person decides (OTO-02)", () => {
  const A = "a1".repeat(32), B = "b2".repeat(32);
  const card = { ...spend, createdAt: "2026-12-16T08:00:00.000Z", expiresAt: null, openEnded: true, shown: A, amountUsd: 12.5, metadata: { toolName: "send_email" },
    artifact: { source: "input", title: "Hello Ada", body: "First line\nSecond line" } };
  const open = (over: object = {}, on: object = card): Step => ({ body: { card: on, shown: A, changed: false, window: "w-1", until: "2026-12-25T13:05:00.000Z", ...over } });
  const yes = { body: { success: true, decision: "APPROVED" } };
  const paths = (r: ReturnType<typeof run>) => r.calls.map(c => c.path.replace("/api/v1/approvals", "") || "list");
  const DECIDED = ["list", "/approval1/open", "/approval1/decide"], OPENED = DECIDED.slice(0, 2);
  const say = (seen: string, ...more: string[]) => ["approve", "approval1", "--yes", "--seen", seen, ...more];

  it("reads the whole card first and sends nothing: since when it waits, no end, and the exact way to say yes", () => {
    const result = run(["approve", "approval1"], [waiting(card), open()]);
    expect([result.status, result.stdout]).toEqual([EXIT.CONFIRMATION_REQUIRED, ""]);
    for (const part of ["Waiting since", "2026", "12.5", "Spend  send_email", "  > Send mail", "  > Hello Ada", "  > First line\n  > Second line", `braavo approve approval1 --yes --seen ${A}`]) expect(result.stderr).toContain(part);
    expect(result.stderr).not.toMatch(/expire|w-1/i);
    expect(paths(result)).toEqual(OPENED);
    expect(result.calls[1].body).toEqual({ shown: A });
  });
  it("a yes to the card that was read carries the window once and never shows it", () => {
    for (const json of [false, true]) {
      const result = run(say(A, ...(json ? ["--json"] : [])), [waiting(card), open(), yes]);
      expect(result.status, result.stderr).toBe(0);
      expect(paths(result)).toEqual(DECIDED);
      expect(result.calls[1].body).toEqual({ shown: A });
      expect(result.calls[2].body).toEqual({ decision: "APPROVED", reason: "via braavo cli", window: "w-1" });
      expect(result.stdout + result.stderr).not.toContain("w-1");
    }
  });
  it("a yes without the value of the card is not a yes, also in JSON and when the list did not say that it waits", () => {
    for (const on of [card, spend]) {
      const text = run(["approve", "approval1", "--yes"], [waiting(on), open()]);
      expect(text.status).toBe(EXIT.CONFIRMATION_REQUIRED);
      expect(text.stderr).toContain(`--seen ${A}`);
      expect(paths(text)).toEqual(OPENED);
    }
    const json = run(["approve", "approval1", "--yes", "--json"], [waiting(card), open()]);
    expect([json.status, json.stdout]).toEqual([EXIT.CONFIRMATION_REQUIRED, ""]);
    const said = JSON.parse(json.stderr);
    expect(said).toMatchObject({ reason: "read_first", retryable: true, next: "approve", command: `braavo approve approval1 --yes --seen ${A}`, card: { id: "approval1", openEnded: true, expiresAt: null } });
    expect(said.card.text).toContain("Second line");
    expect(json.stderr).not.toContain("w-1");
  });
  it("what changed is shown whole and needs a new yes", () => {
    const now = { ...card, description: "Send mail to everybody", shown: B };
    for (const answer of [open({ shown: B, changed: true, window: null, until: null }, now), open({ shown: B }, now), open({ changed: true }, now), open({ window: null }, now)]) {
      const result = run(say(A), [waiting(card), answer]);
      expect(result.status).toBe(EXIT.CONFIRMATION_REQUIRED);
      expect(result.stderr).toContain("  > Send mail to everybody");
      expect(result.stderr).toContain("Nothing was sent.");
      expect(paths(result)).toEqual(OPENED);
    }
    const json = run(say(A, "--json"), [waiting(card), open({ shown: B, changed: true, window: null }, now)]);
    expect(JSON.parse(json.stderr)).toMatchObject({ reason: "changed", command: `braavo approve approval1 --yes --seen ${B}` });
  });
  it("a no and an answer to a question go straight to the decision, however old", () => {
    const no = run(["approve", "approval1", "--deny", "--yes"], [{ body: { success: true, decision: "REJECTED" } }]);
    expect([no.status, paths(no)]).toEqual([0, ["/approval1/decide"]]);
    const answer = run(["approve", "approval1", "--yes", "--answer", " The blue one "], [waiting({ ...card, type: "INPUT", shown: undefined }), yes]);
    expect([answer.status, paths(answer)]).toEqual([0, ["list", "/approval1/decide"]]);
    expect(answer.calls[1].body).toEqual({ decision: "APPROVED", reason: "via braavo cli", note: "The blue one" });
  });
  it("a question gets no yes without an answer: it is printed, and nothing is sent; nor does an approval take one", () => {
    const question = { ...card, type: "INPUT", description: "Which colour?", shown: undefined };
    for (const args of [[], ["--yes"]]) for (const on of [question, { ...question, openEnded: undefined }]) {
      const text = run(["approve", "approval1", ...args], [waiting(on)]);
      expect([text.status, paths(text)]).toEqual([EXIT.CONFIRMATION_REQUIRED, ["list"]]);
      expect(text.stderr).toContain("  > Which colour?");
      expect(text.stderr).toContain("braavo approve approval1 --yes --answer <text>");
    }
    const json = run(["approve", "approval1", "--yes", "--json"], [waiting(question)]);
    expect([json.status, json.stdout, paths(json)]).toEqual([EXIT.CONFIRMATION_REQUIRED, "", ["list"]]);
    expect(JSON.parse(json.stderr)).toMatchObject({ reason: "answer_needed", card: { text: expect.stringContaining("Which colour?") } });
    const other = run(["approve", "approval1", "--yes", "--answer", "x"], [waiting(spend), older]);
    expect([other.status, paths(other)]).toEqual([EXIT.CONFIRMATION_REQUIRED, OPENED]);
    expect(run(["approve", "approval1", "--deny", "--yes", "--answer", "x"], []).status).toBe(EXIT.USAGE);
  });
  it.each([
    ["run_over", "The run is over."], ["workspace_gone", "The company is archived."], ["connection_gone", "The connection was deleted."], ["step_gone", "no longer in the plan"], ["takeover_gone", "Taking this over"],
    ["plan_changed", "The plan has changed"], ["connection_changed", "The connection or its rights have changed"], ["asks_off", "switched off"], ["not_yours", "Only the person this was asked for"], ["later_value", "Only a no is possible now."],
  ])("says why there is no yes: %s", (blocked, sentence) => {
    const gone = blocked === "run_over" || (blocked.endsWith("_gone"));
    const result = run(say(A), [waiting(card), open({ blocked, window: null })]);
    expect(result.status).toBe(EXIT.API);
    expect(result.stderr).toContain(sentence);
    expect(result.stderr.includes("--deny --yes")).toBe(!gone);
    expect(result.stderr).not.toContain("later_value");
    expect(paths(result)).toEqual(OPENED);
    expect(JSON.parse(run(say(A, "--json"), [waiting(card), open({ blocked, window: null })]).stderr)).toEqual({ reason: gone ? "gone" : "only_deny", blocked, retryable: false, next: gone ? "refresh" : "deny" });
  });
  it.each([
    ["APPROVAL_CHANGED", "changed", "This has changed."], ["APPROVAL_WINDOW_OVER", "window_over", "Read it once more"], ["APPROVAL_OPEN_AGAIN", "open_again", "Read it once more"], ["RUN_BUDGET_NO_ROOM", "budget_no_room", "no room in the budget"], ["RUN_BUDGET_UNREADABLE", "budget_unreadable", "Nothing was sent."],
  ])("%s: still open, and nothing is sent again by itself", (code, reason, sentence) => {
    const refused = { status: 409, body: { error: "x", code } };
    const text = run(say(A), [waiting(card), open(), refused]);
    expect(text.status).toBe(EXIT.STILL_OPEN);
    expect(text.stderr).toContain(sentence);
    expect(text.stderr).toContain("braavo approve approval1");
    expect(text.stderr).not.toContain("Do not resend");
    expect(paths(text)).toEqual(DECIDED);
    expect(JSON.parse(run(say(A, "--json"), [waiting(card), open(), refused]).stderr)).toEqual({ status: 409, reason, retryable: true, next: "open" });
  });
  it("what the opening refuses or what cannot be read ends without a decision", () => {
    const decided = run(say(A, "--json"), [waiting(card), { status: 409, body: { error: "Approval already decided" } }]);
    expect(JSON.parse(decided.stderr)).toMatchObject({ reason: "already_decided", retryable: false, next: "refresh" });
    for (const step of [{ body: {} }, open({ shown: "x" }), open({}, { ...card, id: "approval2" }), open({ blocked: 1 }), { status: 403, body: { error: "no" } }, { status: 500, body: {} }]) {
      const result = run(say(A), [waiting(card), step]);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(paths(result)).toEqual(OPENED);
    }
  });
  it("a value that cannot be compared any more, and a pinned control, send nothing", () => {
    const none = run(say(A), [waiting(spend), older]);
    expect(none.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(none.stderr).toContain("This has changed.");
    expect(paths(none)).toEqual(OPENED);
    const pinned = run(["approve", "approval1"], [waiting(card), open({}, { ...card, type: "EXTERNAL_CONTROL", controlReview: { action: "STOP" } })]);
    expect(pinned.status).toBe(EXIT.VERIFICATION_FAILED);
    expect(pinned.stderr).toContain("only be approved on the web, the phone or the desktop");
    expect(pinned.stderr).not.toContain("--seen");
  }, 20_000);
  it("a card of which only the beginning is here gets no yes", () => {
    for (const cut of [{ descriptionCut: true }, { additionalText: `${"x".repeat(2_000)}…` }, { type: "SANDBOX_ESCAPE" }]) {
      const result = run(say(A), [waiting(card), open({}, { ...card, ...cut })]);
      expect(result.status).toBe(EXIT.VERIFICATION_FAILED);
      expect(result.stderr).toContain("longer than what is shown here");
      expect(paths(result)).toEqual(OPENED);
    }
  });
  it("the program's own time is the only end that is shown", () => {
    const ask = { id: "approval1", type: "OUTSIDE_ASK", status: "PENDING", createdAt: card.createdAt, openEnded: true, shown: A, outsideAsk: { program: "Orders", platform: "N8N", text: "Send?" } };
    const until = run(["approve", "--list"], [waiting({ ...ask, expiresAt: "2026-12-30T08:00:00.000Z" })]).stdout;
    expect(until).toContain("Waiting since");
    expect(until).toContain("The program waits until");
    expect(run(["approve", "--list"], [waiting({ ...ask, expiresAt: null }, { ...card, id: "approval2" })]).stdout).not.toContain("waits until");
    const rows = JSON.parse(run(["approve", "--list", "--json"], [waiting({ ...ask, expiresAt: null }, { ...card, id: "approval2" })]).stdout).approvals;
    expect(rows.map((r: { expiresAt: unknown; openEnded: unknown }) => [r.expiresAt, r.openEnded])).toEqual([[null, true], [null, true]]);
  });
  it.each([["run_over", "The run is over."], ["program_deadline", "The program has stopped waiting."], ["later_value", "What this asked about is gone."]])("a card the server closed says why: %s", (gone, sentence) => {
    const steps = [waiting(), waiting(), waiting({ ...spend, status: "REJECTED", decidedBy: null, gone })];
    expect(run(say(A), steps).stderr).toContain(sentence);
    expect(JSON.parse(run(say(A, "--json"), steps).stderr)).toEqual({ status: 409, reason: "gone", gone, retryable: false, next: "refresh" });
  }, 20_000);
  it.each([["--seen", A], ["--yes", "--seen", "short"], ["--yes", "--seen"], ["--deny", "--yes", "--seen", A], ["--advice", "--seen", A], ["--yes", "--seen", "A1".repeat(32)]].map(args => ({ args })))("the value only goes with a yes, whole: $args", ({ args }) => {
    const result = run(["approve", "approval1", ...args], []);
    expect([result.status, result.calls]).toEqual([EXIT.USAGE, []]);
  });
});

const receipt = { id: "rc1", runId: "r1", outcome: "COMPLETED", resultStatus: "UNVERIFIED",
  contentHash: "a".repeat(64), createdAt: "2026-01-01T00:00:00Z", approvalIds: [], evidence: [] };
const missing = { status:"unavailable", source:null, value:null, reason:"no calls" };
const pack = { version:1, receipt, runId:"r1", packHash:"b".repeat(64), truncated:false,
  code:{ commits:missing, pullRequest:{...missing, reason:"yalnız dry-run: gerçek PR açılmadı"}, tests:missing, diff:missing, ci:missing } };
it.each([["cascade", "what is it"], ["fix", "--cmd", "exit 3", "--via", "ask"]])("%s: a Stop after a paid answer shows that answer and still ends as refused, after one request", (...args) => {
  const refused = { error: "Global stop is engaged (company)", code: "SCOPE_STOPPED", errorReason: { code: "SCOPE_STOPPED", params: { mayHaveCost: 1 } } };
  const result = run(args, [{ status: 409, body: { ...refused, stoppedAnswer: { text: "It is 42.", provider: "CEREBRAS", model: "gpt-oss-120b" } } }]);
  expect(result.status).toBe(EXIT.API);
  expect(result.stdout).toMatch(/Answer of an earlier model · CEREBRAS\/gpt-oss-120b\n[^\n]*may have cost money\.\n\nIt is 42\./);
  expect(result.stderr).toMatch(/may have\s+cost\s+money/);
  expect(result.stderr).not.toContain("try again");
  expect(result.calls.map(c => c.path)).toEqual(["/api/v1/research/cascade"]);
  const older = run(args, [{ status: 409, body: refused }]);
  expect(older.status).toBe(EXIT.API);
  expect(older.stdout).not.toContain("earlier model");
});

it.each([["cascade", "what is it"], ["fix", "--cmd", "exit 3", "--via", "ask"]])("%s: a further model that fails after a paid answer shows that answer, says that it failed and still ends as a failure, after one request", (...args) => {
  const result = run(args, [{ status: 500, body: { error: "A further model failed to answer.", stoppedAnswer: { text: "It is 42.", provider: "CEREBRAS", model: "gpt-oss-120b", failed: true } } }]);
  expect(result.status).toBe(EXIT.API);
  expect(result.stdout).toMatch(/Answer of an earlier model · CEREBRAS\/gpt-oss-120b\nA further model failed to answer\.[^\n]*may have cost money\.\n\nIt is 42\./);
  expect(result.stdout).not.toContain("was stopped");
  expect(result.stderr).toContain("A further model failed to answer.");
  expect(result.calls.map(c => c.path)).toEqual(["/api/v1/research/cascade"]);
});

it("reads only the requested server evidence and never upgrades a dry run", () => {
  const args = ["audit","evidence","--run","r1"];
  const result = run(args, [{body:receipt},{body:pack}]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("UNVERIFIED");
  expect(result.stdout).toContain("UNAVAILABLE · yalnız dry-run");
  expect(result.calls.map(c => c.path)).toEqual(["/api/v1/runs/r1/receipt","/api/v1/runs/r1/evidence"]);
  const absent = run([...args,"--json"], [{status:404,body:{error:"private"}}]);
  expect(absent.status).toBe(1);
  expect(JSON.parse(absent.stdout)).toEqual({status:"UNAVAILABLE",reason:"receipt_missing"});
});
