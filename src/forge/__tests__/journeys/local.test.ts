/** Journeys that stay on this computer, with a made-up model: approve a command, approve an employee, keep a budget. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../../exit-codes";
import { builtCli, modelTurn, until, world, type Reply, type World } from "./harness";
import { installProgram } from "../../../test-support/platform";

let cli: ReturnType<typeof builtCli>;
let open: World | undefined;
const folders: string[] = [];
const folder = () => { const d = mkdtempSync(join(tmpdir(), "braavo-journey-work-")); folders.push(d); return d; };
beforeAll(() => { cli = builtCli(); }, 90_000);
afterAll(() => { cli?.remove(); for (const d of folders) rmSync(d, { recursive: true, force: true }); });
afterEach(async () => { await open?.close(); open = undefined; });

/** A model that says these turns, one per call. */
async function model(...turns: Reply[]) {
  open = await world(({ path }) => (path.endsWith("/chat/completions") ? turns.shift() : undefined));
  return open;
}

// CI installs bubblewrap and demands it, as for the coder's own sandbox tests.
// A command needs a sandbox: macOS has one, Linux has bubblewrap, Windows none, so there no command runs.
const sandbox = process.platform === "darwin" || spawnSync("bwrap", ["--ro-bind", "/", "/", "true"]).status === 0;
if (!sandbox && process.env.BRAAVO_REQUIRE_BWRAP === "1") throw new Error("BRAAVO_REQUIRE_BWRAP=1 but bwrap cannot run here");

describe("journey: give the coder a job and approve its command (J13)", () => {
  const command = "echo done > proof.txt";
  const job = async (answer: string) => {
    const at = await model(modelTurn({ tool: "run_command", input: { command } }), modelTurn("Finished."));
    const root = folder();
    const result = await cli.computer(at).run(["code", "write the proof", "--shell", "--model", "OLLAMA/made-up", "--dir", root],
      { cwd: root, answers: [[/Run this command in the sandbox\?/, answer]] });
    expect(result.status, result.stderr).toBe(EXIT.OK);
    expect(result.stdout).toContain(`$ ${command}`);
    expect(result.stdout).toContain("Finished.");
    return join(root, "proof.txt");
  };

  it.runIf(sandbox)("runs the command after a yes", async () => {
    expect(readFileSync(await job("y"), "utf8")).toBe("done\n");
  }, 60_000);

  it.runIf(sandbox)("does not run it after a no (J07)", async () => {
    expect(existsSync(await job("n"))).toBe(false);
  }, 60_000);
});

describe("journey: a budget stops a paid call (J10)", () => {
  it("calls no model when the budget has no room, and calls it when it has", async () => {
    const at = await model(modelTurn("A made-up plan."));
    const pc = cli.computer(at), root = folder();
    expect((await pc.run(["keys", "add", "openai"], { env: { BRAAVO_KEY: "sk-made-up-0123456789" } })).status).toBe(EXIT.OK);
    writeFileSync(join(pc.home, ".braavo", "prices.json"), JSON.stringify({ "OPENAI/made-up": { inputPerM: 1000, outputPerM: 1000 } }));
    const code = (budget: string) => pc.run(["code", "plan it", "--plan", "--model", "OPENAI/made-up", "--budget", budget, "--dir", root], { cwd: root });
    const refused = await code("0.01");
    expect(refused.status).not.toBe(EXIT.OK);
    expect(refused.stderr).toContain("budget");
    expect(at.calls).toEqual([]);
    const allowed = await code("100");
    expect(allowed.stdout).toContain("A made-up plan.");
    expect(at.calls).toHaveLength(1);
  }, 60_000);
});

describe("journey: a goal is checked, goes on with what is missing, and is finished", () => {
  it("finishes only after the server's own answer to the daemon", async () => {
    const turns = [modelTurn(JSON.stringify({ facts: [], assumptions: [], plan: [{ assignee: "General Manager", instruction: "Draft the page" }] })), modelTurn("A draft"),
      modelTurn(JSON.stringify({ done: true, progressing: true, next: "finish", reason: "drafted" })), modelTurn("The page is drafted."),
      modelTurn(JSON.stringify({ facts: [], assumptions: [], plan: [{ assignee: "General Manager", instruction: "Add the prices" }] })), modelTurn("Prices added"),
      modelTurn(JSON.stringify({ done: true, progressing: true, next: "finish", reason: "complete" })), modelTurn("The page has prices.")];
    let passed = false;
    const at = open = await world(({ path, body }) => {
      if (path.endsWith("/chat/completions")) return turns.shift();
      if (!path.endsWith("/jobs/goal-verification")) return undefined;
      return { body: { result: passed ? { ...body, tenantId: "tenant", userId: "owner", verifierId: "reviewer", verdict: "pass", evidenceSha256: "c".repeat(64), issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 } : null } };
    });
    const pc = cli.computer(at);
    writeFileSync(join(pc.home, ".braavo", "config.json"), JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token: "made-up" }), { mode: 0o600 });
    const env = { BRAAVO_API_URL: "https://braavolabs.com/api/v1" };
    const braavo = (...args: string[]) => pc.run(args, { env });
    const ok = async (...args: string[]) => {
      const result = await braavo(...args);
      expect(result.status, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(EXIT.OK);
      return result.stdout;
    };
    expect((await pc.run(["daemon", "start"], { env: { ...env, BRAAVO_GOAL_FINISH: "1" } })).status).toBe(EXIT.OK);
    try {
      await ok("company", "init", "Made Up", "--templates", "ceo");
      await ok("company", "set", "General Manager", "--model", "OLLAMA/made-up");
      const goal = JSON.parse(await ok("company", "goal", "add", "Launch the page", "--run", "--json")) as { id: string };
      const shown = async () => JSON.parse(await ok("company", "goal", "show", goal.id, "--json")) as { status: string; ledger: { awaitingVerification?: boolean; turns: number } };
      const waits = (used: number) => until(async () => { const g = await shown(); return g.ledger?.awaitingVerification && g.ledger.turns === used; }, `a goal that waits after ${used} turns`);
      await waits(4);

      const early = await braavo("company", "goal", "verify", goal.id, "--tenant", "tenant", "--finish");
      expect(early.status).not.toBe(EXIT.OK);
      expect(early.stderr).toContain("no valid check");
      expect(await ok("company", "goal", "run", goal.id, "--again", "The prices are missing")).toContain("goes on with what is missing");
      await waits(8);

      passed = true;
      const done = await ok("company", "goal", "verify", goal.id, "--tenant", "tenant", "--finish");
      expect(done).toContain(`Goal finished: ${goal.id}. Checked by reviewer`);
      const page = await ok("company", "goal", "show", goal.id);
      for (const text of ["Status: DONE", "- The prices are missing", "The page has prices.", "Checked by reviewer at"]) expect(page).toContain(text);
      for (const wrong of [["verify", goal.id, "--tenant", "tenant", "--finish", "maybe"], ["revision", goal.id, "--tenant", "tenant", "--finish"], ["run", goal.id, "--again"]])
        expect((await braavo("company", "goal", ...wrong)).status).toBe(EXIT.USAGE);
      expect(at.calls.filter(c => c.path.endsWith("/jobs/goal-verification"))).toHaveLength(2);
    } finally {
      await pc.run(["daemon", "stop"], { env });
    }
  }, 90_000);
});

describe("journey: a CLI employee asks, the person decides (J13, J06, J07)", () => {
  it("starts the local company, runs a task, approves the edit, refuses the command", async () => {
    const at = await model();
    const pc = cli.computer(at), work = folder();
    // The made-up agent stands in for the provider's own program, installed at another path under its own name.
    const agent = join(process.cwd(), "src/daemon/__tests__/fixtures/fake-acp-agent.cjs");
    const program = installProgram(folder(), "gemini", `require(${JSON.stringify(agent)});\n`);
    writeFileSync(join(pc.home, ".braavo", "adapters.json"), JSON.stringify({ gemini: { command: program, args: ["--acp"] } }));
    const braavo = async (...args: string[]) => {
      const result = await pc.run(args);
      expect(result.status, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(EXIT.OK);
      return result.stdout;
    };
    expect((await pc.run(["daemon", "start"], { env: { GEMINI_API_KEY: "made-up-key" } })).status).toBe(EXIT.OK);
    try {
      await braavo("company", "init", "Made Up", "--templates", "market-analyst");
      await braavo("company", "hire-cli", "gemini", "--workdir", work, "--name", "Helper");
      await braavo("company", "task", "add", "Update the notes", "--agent", "Helper");
      const tasks = async () => JSON.parse(await braavo("company", "task", "list", "--json")).tasks as Array<{ id: string; status: string }>;
      const [task] = await tasks();
      const running = pc.run(["company", "task", "run", task!.id]);
      const waiting = () => until(async () => (JSON.parse(await braavo("company", "approvals", "--json")) as Array<{ id: string; title: string }>)[0], "a question");

      // The next question, once the one before it is decided.
      const asked = new Set<string>();
      const question = async (about: string) => {
        const found = await until(async () => { const first = await waiting(); return !asked.has(first.id) && first; }, about);
        expect(found.title).toContain(about);
        asked.add(found.id);
        return found.id;
      };
      await braavo("company", "approve", await question("Edit notes.md"));
      await braavo("company", "approve", await question("rm -rf build"), "--deny");
      await braavo("company", "approve", await question("/etc/hosts"), "--deny");

      expect((await running).status).toBe(EXIT.OK);
      expect((await tasks())[0]!.status).toBe("DONE");
      const shown = await braavo("company", "task", "show", task!.id);
      expect(shown).toContain("✓ edit · Edit notes.md");
      expect(shown).toContain("✗ execute · rm -rf build");
      expect(shown).toContain("Done: notes updated; outside read refused.");
    } finally {
      await pc.run(["daemon", "stop"]);
    }
  }, 90_000);
});
