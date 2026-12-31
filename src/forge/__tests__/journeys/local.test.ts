/** Journeys that stay on this computer, with a made-up model: approve a command, approve an employee, keep a budget. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT } from "../../exit-codes";
import { builtCli, modelTurn, until, world, type Reply, type World } from "./harness";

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

describe("journey: a CLI employee asks, the person decides (J13, J06, J07)", () => {
  it("starts the local company, runs a task, approves the edit, refuses the command", async () => {
    const at = await model();
    const pc = cli.computer(at), work = folder();
    // The made-up agent stands in for the provider's own program, installed at another path under its own name.
    const program = join(folder(), "gemini");
    const agent = join(process.cwd(), "src/daemon/__tests__/fixtures/fake-acp-agent.cjs");
    writeFileSync(program, `#!${process.execPath}\nrequire(${JSON.stringify(agent)});\n`, { mode: 0o755 });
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
