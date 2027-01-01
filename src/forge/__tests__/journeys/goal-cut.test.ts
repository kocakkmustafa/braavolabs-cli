/** Journey: the background program ends while a goal waits for the model; after the next start the goal goes on. */
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EXIT } from "../../exit-codes";
import { builtCli, modelTurn, until, world, type Reply, type World } from "./harness";

let cli: ReturnType<typeof builtCli>;
let open: World | undefined;
beforeAll(() => { cli = builtCli(); }, 90_000);
afterAll(() => { cli?.remove(); });
afterEach(async () => { await open?.close(); open = undefined; });

const plan = (instruction: string) => modelTurn(JSON.stringify({ facts: [], assumptions: [], plan: [{ assignee: "General Manager", instruction }] }));
const met = modelTurn(JSON.stringify({ done: true, progressing: true, next: "finish", reason: "ok" }));

it("a goal goes on after a kill and after a stop, a running one is left alone, and a finished result still waits for its check", async () => {
  // Answers in order; without one the model begins and never ends.
  const turns: Reply[] = [plan("Draft the page")];
  const at = open = await world(({ path }) => (path.endsWith("/chat/completions") ? turns.shift() ?? { hold: true } : undefined));
  const asked = (n: number) => until(() => at.calls.filter(c => c.path.endsWith("/chat/completions")).length === n, `${n} questions to the model`);
  const pc = cli.computer(at);
  writeFileSync(join(pc.home, ".braavo", "config.json"), JSON.stringify({ apiUrl: at.api, token: "made-up" }), { mode: 0o600 });
  const ok = async (...args: string[]) => {
    const result = await pc.run(args, { env: { BRAAVO_GOAL_FINISH: "1" } });
    expect(result.status, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(EXIT.OK);
    return result.stdout;
  };
  const state = join(pc.home, ".braavo", "daemon", "state.json");
  const pid = () => (JSON.parse(readFileSync(state, "utf8")) as { pid: number }).pid;
  const alive = (id: number) => { try { process.kill(id, 0); return true; } catch { return false; } };
  await ok("daemon", "start");
  try {
    await ok("company", "init", "Made Up", "--templates", "ceo");
    await ok("company", "set", "General Manager", "--model", "OLLAMA/made-up");
    const goal = JSON.parse(await ok("company", "goal", "add", "Launch the page", "--run", "--json")) as { id: string };
    const shown = async () => JSON.parse(await ok("company", "goal", "show", goal.id, "--json")) as { status: string; note: string | null; result: string | null; reviewBudgetHash: string | null; ledger: { awaitingVerification?: boolean; turns: number } };
    const waits = () => until(async () => { const g = await shown(); return g.status === "WAITING" && g; }, "a goal that waits");
    await asked(2); // the step is out

    // A second start, also one from the same moment, ends and touches nothing.
    for (const env of [{}, { JOURNEY_EARLY_LOOK: "1" }] as Record<string, string>[]) {
      const second = await pc.run(["daemon", "run"], { env });
      expect(second.status).not.toBe(EXIT.OK);
      expect(second.stderr).toContain(`pid ${pid()}`);
      expect((await shown()).status).toBe("RUNNING");
    }

    const first = pid();
    process.kill(first, "SIGKILL");
    await until(() => !alive(first), "the end of the program");
    await ok("daemon", "start");
    expect(await shown()).toMatchObject({ status: "WAITING", note: expect.stringContaining("run the goal again") });

    turns.push(modelTurn("A draft"), met, modelTurn("The page is drafted."));
    await ok("company", "goal", "run", goal.id);
    const done = await waits();
    expect(done).toMatchObject({ result: expect.stringContaining("The page is drafted."), reviewBudgetHash: expect.stringMatching(/^[a-f0-9]{64}$/), ledger: { awaitingVerification: true, turns: 5 } });
    await asked(5);

    await ok("company", "goal", "run", goal.id, "--again", "The prices are missing");
    await asked(6); // the new plan is asked for
    await ok("daemon", "stop");
    expect(existsSync(state)).toBe(false);
    await ok("daemon", "start");
    expect(await shown()).toMatchObject({ status: "WAITING", result: done.result, note: expect.stringContaining("still waits for its check"), ledger: { awaitingVerification: true, turns: 6 } });
  } finally {
    await pc.run(["daemon", "stop"]);
  }
}, 120_000);

it("a call cut off by a kill is counted at the person's own price, and the goal goes on inside its budget", async () => {
  const turns: Reply[] = [plan("Draft the page")];
  const at = open = await world(({ path }) => (path.endsWith("/chat/completions") ? turns.shift() ?? { hold: true } : undefined));
  const asked = (n: number) => until(() => at.calls.filter(c => c.path.endsWith("/chat/completions")).length === n, `${n} questions to the model`);
  const pc = cli.computer(at);
  const ok = async (args: string[], env: Record<string, string> = {}) => {
    const result = await pc.run(args, { env });
    expect(result.status, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(EXIT.OK);
    return result.stdout;
  };
  writeFileSync(join(pc.home, ".braavo", "prices.json"), JSON.stringify({ "GROQ/made-up": { inputPerM: 1, outputPerM: 1 } }));
  await ok(["keys", "add", "groq"], { BRAAVO_KEY: "gsk-made-up-0123456789" });
  await ok(["daemon", "start"]);
  try {
    await ok(["company", "init", "Made Up", "--templates", "ceo"]);
    await ok(["company", "set", "General Manager", "--model", "GROQ/made-up"]);
    await ok(["company", "budget", "10"]);
    const goal = JSON.parse(await ok(["company", "goal", "add", "Launch the page", "--run", "--json"])) as { id: string };
    await asked(2);
    const { pid } = JSON.parse(readFileSync(join(pc.home, ".braavo", "daemon", "state.json"), "utf8")) as { pid: number };
    process.kill(pid, "SIGKILL");
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "the end of the program");
    await ok(["daemon", "start"]);
    const db = new DatabaseSync(join(pc.home, ".braavo", "braavo.db"), { readOnly: true });
    const rows = db.prepare("SELECT input_tokens, output_tokens, usd, priced FROM cost_event ORDER BY rowid").all() as { input_tokens: number; output_tokens: number; usd: number; priced: number }[];
    db.close();
    expect(rows.map(r => r.priced)).toEqual([1, 1]);
    expect(rows[1]!.output_tokens).toBeGreaterThan(1_000); // the worst case of the cut call
    expect(rows[1]!.usd).toBeCloseTo((rows[1]!.input_tokens + rows[1]!.output_tokens) / 1e6, 9);
    turns.push(modelTurn("A draft"), met, modelTurn("The page is drafted."));
    await ok(["company", "goal", "run", goal.id]);
    await until(async () => (JSON.parse(await ok(["company", "goal", "show", goal.id, "--json"])) as { result: string | null }).result, "a result");
  } finally {
    await pc.run(["daemon", "stop"]);
  }
}, 90_000);
