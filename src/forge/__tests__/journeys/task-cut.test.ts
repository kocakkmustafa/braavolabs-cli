/** Journey: the background program is killed while an employee's task waits for the model; after the next start it can be run again. */
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../../exit-codes";
import { builtCli, modelTurn, until, world, type Reply, type World } from "./harness";

let cli: ReturnType<typeof builtCli>;
let open: World | undefined;
beforeAll(() => { cli = builtCli(); }, 90_000);
afterAll(() => { cli?.remove(); });
afterEach(async () => { await open?.close(); open = undefined; });

it("a task that was cut off can be run again, and a running one is left alone by a second start", async () => {
  // Answers in order; without one the model begins and never ends.
  const turns: Reply[] = [];
  const at = open = await world(({ path }) => (path.endsWith("/chat/completions") ? turns.shift() ?? { hold: true } : undefined));
  const asked = (n: number) => until(() => at.calls.filter(c => c.path.endsWith("/chat/completions")).length === n, `${n} questions to the model`);
  const pc = cli.computer(at);
  writeFileSync(join(pc.home, ".braavo", "config.json"), JSON.stringify({ apiUrl: at.api, token: "made-up" }), { mode: 0o600 });
  const ok = async (...args: string[]) => {
    const result = await pc.run(args);
    expect(result.status, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(EXIT.OK);
    return result.stdout;
  };
  const pid = () => (JSON.parse(readFileSync(join(pc.home, ".braavo", "daemon", "state.json"), "utf8")) as { pid: number }).pid;
  const alive = (id: number) => { try { process.kill(id, 0); return true; } catch { return false; } };
  await ok("daemon", "start");
  try {
    await ok("company", "init", "Made Up", "--templates", "ceo");
    await ok("company", "set", "General Manager", "--model", "OLLAMA/made-up");
    await ok("company", "task", "add", "Write the notes", "--agent", "General Manager");
    const task = async () => (JSON.parse(await ok("company", "task", "list", "--json")).tasks as Array<{ id: string; status: string }>)[0]!;
    const { id } = await task();
    const running = pc.run(["company", "task", "run", id]);
    await asked(1);

    const second = await pc.run(["daemon", "run"]);
    expect(second.status).not.toBe(EXIT.OK);
    expect((await task()).status).toBe("RUNNING");

    const first = pid();
    process.kill(first, "SIGKILL");
    await until(() => !alive(first), "the end of the program");
    await running;
    await ok("daemon", "start");
    expect((await task()).status).toBe("CANCELLED");
    await asked(1); // nothing was asked by itself

    turns.push(modelTurn("The notes are written."));
    await ok("company", "task", "reopen", id);
    await ok("company", "task", "run", id);
    expect((await task()).status).toBe("DONE");
    await asked(2);
  } finally {
    await pc.run(["daemon", "stop"]);
  }
}, 90_000);
