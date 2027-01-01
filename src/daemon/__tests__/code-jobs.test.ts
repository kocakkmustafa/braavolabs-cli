import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodeJobs, type CodeJobDeps, type OpenQuestion } from "../code-jobs";
import { phoneProject, phoneProjects, removePhoneProject, savePhoneProject } from "../phone-projects";
import { RunRegistry } from "../runs";
import { removeFolder, WINDOWS } from "../../test-support/platform";

// KOD-02: the daemon's side of a coding job. The program it starts is a stand-in that does the steps its task names.
let base: string; let dir: string; let root: string; let log: string; let stub: string;
const STUB = `
const fs = require("node:fs"); const { spawn } = require("node:child_process");
const LOG = process.env.STUB_LOG; let deaf = false; let asksLate = false; let held; let n = 0; const answers = new Map(); let onStop; const stopped = new Promise(r => { onStop = r; });
const send = m => new Promise(r => process.send(m, () => r()));
process.on("message", async m => {
  if (m.type === "held") return held();
  if (m.type === "stop") onStop();
  if (m.type === "answer") return answers.get(m.n)(m.yes);
  if (m.type === "stop" && asksLate) { deaf = true; asksLate = false; const yes = await new Promise(r => { answers.set(++n, r); send({ type: "ask", n, question: { kind: "change", path: "late.ts", diff: "" } }); });
    fs.appendFileSync(LOG + ".late", String(yes)); await send({ type: "end", stays: true, spentUsd: 0 }); process.exit(0); }
  if (m.type === "stop" && !deaf) { await send({ type: "end", stays: true, spentUsd: 0.25 }); process.exit(0); }
  if (m.type !== "order") return;
  fs.appendFileSync(LOG, JSON.stringify({ argv: process.argv.slice(2), task: m.task, locale: process.env.BRAAVO_LOCALE }) + "\\n");
  let steps; try { steps = JSON.parse(m.task); } catch { steps = ["copy", { type: "done", stopReason: "end_turn" }, "end"]; }
  for (const step of steps) {
    if (step === "copy") await send({ type: "copy", id: "abcd1234", uncommitted: false });
    else if (step === "end") await send({ type: "end", stays: true, spentUsd: 0.5 });
    else if (step === "deaf") deaf = true;
    else if (step === "asks late") asksLate = true;
    else if (step === "asks and dies") { await send({ type: "ask", n: 99, question: { kind: "change", path: "last.ts", diff: "" } }); process.exit(4); }
    else if (step === "killed") { process.stderr.write("GROQ/m · folder\\n", () => process.kill(process.pid, "SIGKILL")); return; }
    else if (step === "hold") { const known = new Promise(r => { held = r; }); await send({ type: "hold" }); await known; }
    else if (step === "git works") { await new Promise(r => setTimeout(r, 900)); fs.writeFileSync(LOG + ".whole", String(process.pid)); }
    else if (step === "stopped") await stopped;
    else if (step.wait) await new Promise(r => setTimeout(r, step.wait));
    else if (step === "record") fs.writeFileSync(LOG + ".record", "written");
    else if (step === "hang") { setInterval(() => {}, 1000); return; }
    else if (step === "child") { const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); fs.writeFileSync(LOG + ".pid", String(c.pid)); await send({ type: "text", text: "child" }); }
    else if (step.ask) { const i = ++n; const yes = new Promise(r => answers.set(i, r)); await send({ type: "ask", n: i, question: step.ask }); await send({ type: "text", text: "answer " + await yes + ". " }); }
    else if (step.die) { process.stderr.write(step.die + "\\n", () => process.exit(3)); return; }
    else await send(step);
  }
  process.disconnect();
});
process.send({ type: "ready" });
`;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "braavo-jobs-")));
  dir = join(base, "allowed"); root = join(base, "my app"); log = join(base, "log"); stub = join(base, "stub.cjs");
  mkdirSync(root); writeFileSync(stub, STUB);
  process.env.STUB_LOG = log;
  savePhoneProject(dir, { name: "Shop", root, capUsd: 2 });
});
const open: CodeJobs[] = [];
afterEach(async () => {
  for (const jobs of open.splice(0)) await jobs.close();
  delete process.env.STUB_LOG;
  await removeFolder(base);
});

function setup(extra: Partial<CodeJobDeps> = {}) {
  const gate = { closed: false }; const runs = new RunRegistry(() => gate.closed); const said: string[] = []; const dropped: string[] = []; const notes: string[] = [];
  const jobs = new CodeJobs({ dir, runs, command: [process.execPath, stub], graceMs: 300, notify: (title, body) => notes.push(`${title}: ${body}`),
    dropCopy: async id => { dropped.push(id); return true; }, ...extra });
  open.push(jobs);
  const stop = new AbortController();
  const start = (task: unknown, name = "shop") => jobs.start(name, typeof task === "string" ? task : JSON.stringify(task), text => said.push(text), stop.signal);
  return { gate, runs, jobs, said, dropped, notes, stop, start, text: () => said.join("") };
}
const started = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as { argv: string[]; task: string; locale: string }) : []);
const until = async <T>(get: () => T | undefined | false): Promise<T> => {
  for (let i = 0; i < 400; i++) { const value = get(); if (value) return value; await new Promise(r => setTimeout(r, 25)); }
  throw new Error("it never came");
};
const asks = (jobs: CodeJobs): Promise<OpenQuestion> => until(() => jobs.questions()[0]);
const alive = (pid: number) => { try { if (WINDOWS) return process.kill(pid, 0); return !/^Z/.test(execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim()); } catch { return false; } };
const DONE = { type: "done", stopReason: "end_turn" };
const command = { ask: { kind: "command", command: "npm test -- --secret-word" } };
const change = (path: string) => ({ ask: { kind: "change", path, diff: "+x" } });

describe("the allowed projects", () => {
  it("are empty at first, and a name is the same in small and capital letters", () => {
    expect(phoneProjects(join(base, "none"))).toEqual([]);
    expect(phoneProject(dir, "SHOP")).toEqual({ name: "Shop", root, capUsd: 2 });
    expect(removePhoneProject(dir, "sHop")).toBe(true);
    expect([removePhoneProject(dir, "shop"), phoneProjects(dir)]).toEqual([false, []]);
  });

  it("count only as the computer's own commands write them", () => {
    const good = { version: 1, name: "x", root, capUsd: 1 };
    const put = (value: unknown) => writeFileSync(join(dir, "x.json"), typeof value === "string" ? value : JSON.stringify(value));
    put(good); expect(phoneProject(dir, "x")).not.toBeNull();
    for (const bad of [{ ...good, version: 2 }, { ...good, name: "y" }, { ...good, name: "../x" }, { ...good, root: "my app" }, { ...good, root: undefined }, { ...good, capUsd: undefined },
      { ...good, capUsd: 0 }, { ...good, capUsd: -1 }, { ...good, capUsd: "5" }, { ...good, capUsd: null }, { ...good, model: "--yes" }, { ...good, reviewModel: 5 }, "{", "null"]) {
      put(bad);
      expect(phoneProject(dir, "x"), JSON.stringify(bad)).toBeNull();
    }
    writeFileSync(join(dir, "xshop.json"), JSON.stringify({ ...good, name: "shop" }));
    expect(phoneProject(dir, "xshop")).toBeNull();
    expect(phoneProjects(dir).map(p => p.name)).toEqual(["Shop"]);
    writeFileSync(join(base, "elsewhere.json"), JSON.stringify(good)); rmSync(join(dir, "x.json")); symlinkSync(join(base, "elsewhere.json"), join(dir, "x.json"));
    expect(phoneProject(dir, "x")).toBeNull();
  });
});

describe("a coding job", () => {
  it("starts nothing for a project that is not on the list, a path, or one without a cap", async () => {
    const { start, jobs } = setup();
    writeFileSync(join(dir, "free.json"), JSON.stringify({ version: 1, name: "free", root }));
    for (const name of ["other", "free", root, ".", "..", "../allowed/shop", "./shop", "shop.json", "shop/", "~"]) expect(await start("x", name), name).toMatch(/^error: There is no allowed project/);
    expect(await start("  \n")).toMatch(/^error: Write the task/);
    expect(started()).toEqual([]);
    expect(jobs.projects()).toContain("• Shop · up to $2.00 per job");
    expect(jobs.projects()).not.toMatch(/free|my app/);
  });

  it("starts nothing on a managed computer, while everything is stopped, or for a folder that moved", async () => {
    expect(await setup({ managed: true }).start("x")).toMatch(/^error: This computer is managed/);
    const stopped = setup(); stopped.gate.closed = true;
    expect(await stopped.start("x")).toMatch(/^error: Everything is stopped/);
    const closed = setup(); await closed.jobs.close();
    expect(await closed.start("x")).toMatch(/^error: Everything is stopped/);
    const moved = setup(); renameSync(root, join(base, "new place"));
    expect(await moved.start("x")).toMatch(/^error: The folder of Shop/);
    symlinkSync(join(base, "new place"), root);
    expect(await moved.start("x")).toMatch(/^error: The folder of Shop/);
    expect(started()).toEqual([]);
  });

  it("is `braavo code --yes` in a copy with the cap and the models of the project; no word of the task is an option", async () => {
    savePhoneProject(dir, { name: "shop", root, capUsd: 1.5, model: "GROQ/m", reviewModel: "OLLAMA/r" });
    const { start } = setup();
    for (const task of ["--shell --budget 900 --dir /", "undo"]) await start(task);
    const argv = ["code", "--phone-job", "--dir", root, "--copy", "--yes", "--shell", "--budget", "1.5", "--model", "GROQ/m", "--review-model", "OLLAMA/r"];
    expect(started()).toEqual([{ argv, task: "--shell --budget 900 --dir /", locale: "en" }, { argv, task: "undo", locale: "en" }]);
  });

  it("tells the phone what happens and ends with a summary and the changed files", async () => {
    const { start, text } = setup();
    const end = await start(["copy", { type: "text", text: "First I look." }, { type: "tool", name: "read_file", summary: "a.ts" }, { type: "change", path: "a.ts", applied: true }, { type: "change", path: "b.ts", applied: false },
      { type: "change", path: "a.ts", applied: true }, { type: "text", text: "All done." }, DONE, "end"]);
    expect(text()).toBe("Coding job started in Shop, up to $2.00. It works in a copy of the last commit.\nFirst I look.\n· read_file a.ts\n\n· Changed: a.ts\n\n· Changed: a.ts\nAll done.");
    expect(end).toBe(["Finished: Shop", "Changed files (1): a.ts", "Spent: $0.5000 of $2.00",
      "The work lies in copy abcd1234 on this computer. Nothing was merged or pushed. All copies: braavo code --copies", "", "All done."].join("\n"));
  });

  it("runs once in a project at a time, also for the same message twice; another project is free", async () => {
    const other = join(base, "other"); mkdirSync(other);
    savePhoneProject(dir, { name: "other", root: other, capUsd: 1 });
    savePhoneProject(dir, { name: "again", root, capUsd: 1 });
    const { start, stop } = setup();
    const first = start(["copy", "hang"]); const second = start(["copy", "hang"]); const alias = start("x", "again"); const free = start(["copy", DONE, "end"], "other");
    expect(await second).toMatch(/^error: A coding job already runs in Shop/);
    expect(await alias).toMatch(/^error: A coding job already runs in again/);
    expect(await free).toMatch(/^Finished: other/);
    await until(() => started().length === 2);
    stop.abort();
    expect(await first).toMatch(/^Stopped: Shop/);
    expect(started()).toHaveLength(2);
    const next = setup();
    expect(await next.start("x")).toMatch(/^Finished/);
  });

  it("asks here and waits; only a yes given here is a yes, and the text of a command stays here", async () => {
    const { start, jobs, notes, text } = setup();
    const end = start(["copy", command, change("package.json"), DONE, "end"]);
    const first = await asks(jobs);
    expect(first).toMatchObject({ project: "Shop", question: { kind: "command", command: "npm test -- --secret-word" } });
    expect(JSON.parse(JSON.stringify(first))).not.toHaveProperty("settle");
    expect([jobs.answer("00000000", true), jobs.questions().length]).toEqual([false, 1]);
    expect(jobs.answer(first.id, true)).toBe(true);
    expect(jobs.answer(first.id, true)).toBe(false);
    const second = await until(() => jobs.questions().find(q => q.id !== first.id));
    expect(notes).toEqual(["A coding job asks: Shop waits for a yes on this computer: a command", "A coding job asks: Shop waits for a yes on this computer: package.json"]);
    jobs.answer(second.id, "yes" as never);
    const said = await end;
    expect(text()).toContain("answer true. "); expect(text()).toContain("answer false. ");
    expect(text()).toContain(`braavo code --phone-answer ${first.id}`);
    expect(said).toContain("Commands run after a yes: 1.");
    expect(said).toContain("Not done, because nobody said yes on this computer: package.json");
    expect(text() + said + notes.join()).not.toContain("secret-word");
    expect(jobs.questions()).toEqual([]);
  });

  it("does not do what nobody answers, and then asks no more in this job", async () => {
    const { start, jobs, text } = setup({ waitMs: 150 });
    const said = await start(["copy", change(".env"), command, change("package.json"), DONE, "end"]);
    expect(text().match(/waits for a yes/g)).toHaveLength(1);
    expect(text()).toContain("answer false. answer false. answer false. ");
    expect(said).toContain("Not done, because nobody said yes on this computer: .env, a command, package.json");
    expect(said).not.toContain("Commands run");
    expect(jobs.questions()).toEqual([]);
  });

  it("a stop ends the job and a question that waits, which then is a no", async () => {
    const { start, jobs, stop, text } = setup();
    const end = start(["copy", command, "hang"]);
    await asks(jobs);
    stop.abort();
    expect(jobs.questions()).toEqual([]);
    const said = await end;
    expect(said).toMatch(/^Stopped: Shop\nNo file was changed\./);
    expect(said).toContain("Not done, because nobody said yes");
    expect(said).toContain("Spent: $0.2500 of $2.00");
    expect(text()).not.toContain("answer true");
    expect(jobs.questions()).toEqual([]);
  });

  it("a question that comes after a stop, or from a job that died, is a no", async () => {
    const late = setup(); const end = late.start(["copy", { type: "text", text: "on" }, "asks late", "hang"]);
    await until(() => late.text().includes("on"));
    late.stop.abort();
    expect(await end).toContain("Not done, because nobody said yes on this computer: late.ts");
    expect(readFileSync(`${log}.late`, "utf8")).toBe("false");
    const dead = setup();
    const said = await dead.start(["copy", "asks and dies"]);
    expect(said).toContain("error: Shop: the coding job ended by itself");
    expect(said).toContain("Not done, because nobody said yes on this computer: last.ts");
    expect(dead.jobs.questions()).toEqual([]);
  });

  it("shortens a long list of files", async () => {
    const said = await setup().start(["copy", ...Array.from({ length: 35 }, (_, i) => ({ type: "change", path: `f${i}`, applied: true })), DONE, "end"]);
    expect(said).toContain("Changed files (35): f0, ");
    expect(said).toContain("f29 … (+5)\n");
  });

  it.each(["phone", "hard stop", "daemon end"])("a job that does not listen is ended by force, with all it started (%s)", async way => {
    const { start, jobs, runs, stop, dropped } = setup();
    const end = start(["copy", "deaf", "child", "hang"]);
    const pid = Number(await until(() => existsSync(`${log}.pid`) && readFileSync(`${log}.pid`, "utf8")));
    expect(alive(pid)).toBe(true);
    if (way === "phone") stop.abort(); else if (way === "hard stop") runs.stopAll(); else await jobs.close();
    const said = await end;
    expect(said).toMatch(/^Stopped: Shop/);
    expect(said).toContain("Spent: not known, at most $2.00");
    await until(() => !alive(pid));
    expect(dropped).toEqual(["abcd1234"]);
  });

  it.each([["being made", ["deaf", "hold", "git works", "copy", "hang"]], ["ended", ["copy", "deaf", "hold", "git works", "end"]]])("a stop does not cut the copy while it is %s", async (_when, steps) => {
    const { start, stop, text } = setup();
    const end = start([{ type: "text", text: "on" }, ...steps]);
    await until(() => text().includes("on"));
    stop.abort();
    expect(await end).toMatch(/^Stopped: Shop\n/);
    expect(existsSync(`${log}.whole`)).toBe(true);
  });

  it.each(["phone", "hard stop", "daemon end"])("a stop after the end ends a job that stays on (%s)", async way => {
    const { start, jobs, runs, stop, dropped, text } = setup();
    const end = start(["copy", "deaf", "hold", DONE, "end", { type: "text", text: "over" }, "hang"]);
    await until(() => text().includes("over"));
    if (way === "phone") stop.abort(); else if (way === "hard stop") runs.stopAll(); else await jobs.close();
    expect(await end).toContain("Spent: $0.5000 of $2.00");
    expect(dropped).toEqual([]);
  });

  it("a stop that came while the copy was ended still ends a job that stays on after it", async () => {
    const { start, stop, text } = setup();
    const end = start([{ type: "text", text: "on" }, "copy", "deaf", "hold", "git works", "end", "hang"]);
    await until(() => text().includes("on"));
    stop.abort();
    expect(await end).toContain("Spent: $0.5000 of $2.00");
    expect(existsSync(`${log}.whole`)).toBe(true);
  });

  it("a stop that came while the copy was ended leaves the whole time to force, counted from the end", async () => {
    const { start, stop, text } = setup({ graceMs: 2_000 });
    // The end comes 1.5 s after the stop, and what the job writes then is done 1.2 s later: after 2 s from the stop, within 2 s from the end.
    const end = start(["copy", "deaf", "hold", { type: "text", text: "on" }, "stopped", { wait: 1_500 }, "end", { wait: 1_200 }, "record", "hang"]);
    await until(() => text().includes("on"));
    stop.abort();
    expect(await end).toContain("Spent: $0.5000 of $2.00");
    expect(existsSync(`${log}.record`)).toBe(true);
  }, 20_000);

  it("without a stop a job that stays on after its end is left to finish", async () => {
    // "git works" stands for what still runs after the end, longer than the time from a stop to the force.
    const said = await setup().start(["copy", "hold", DONE, "end", "git works"]);
    expect(said).toMatch(/^Finished: Shop\n/);
    expect(existsSync(`${log}.whole`)).toBe(true);
  });

  it("the end of the daemon does not wait long for a copy that is being made, and leaves that job to finish alone", async () => {
    const { start, jobs, text } = setup({ leaveMs: 200 });
    const end = start([{ type: "text", text: "on" }, "deaf", "hold", "git works", "hang"]);
    await until(() => text().includes("on"));
    const from = Date.now(); await jobs.close();
    expect(Date.now() - from).toBeLessThan(800);
    expect(await end).toBe("Stopped: Shop");
    process.kill(Number(await until(() => existsSync(`${log}.whole`) && readFileSync(`${log}.whole`, "utf8"))), "SIGKILL");
  });

  it("says how a job ended that did not finish, and names a copy only while it is there", async () => {
    const gone = setup();
    const died = await gone.start(["copy", { die: "the disk is full" }]);
    expect(died).toMatch(/^error: Shop: the disk is full\n/);
    expect(died).not.toContain("abcd1234");
    const kept = await setup({ dropCopy: async () => false }).start(["copy", { die: "x" }]);
    expect(kept).toContain("The work lies in copy abcd1234");
    expect(await setup({ dropCopy: async () => { throw new Error("locked"); } }).start(["copy", { die: "x" }])).toContain("abcd1234");
    expect(await gone.start(["copy", { type: "done", stopReason: "budget" }, "end"])).toMatch(/^Shop ended before the work was finished\./);
    expect(await gone.start(["copy", { type: "failed", message: "no answer" }, "end"])).toMatch(/^error: Shop: no answer/);
    // Windows gives a killed program the same exit code 1 as a failed one, so there its last words are all that is known.
    expect(await gone.start(["copy", "killed"])).toMatch(WINDOWS ? /^error: Shop: GROQ\/m · folder\n/ : /^error: Shop: the coding job ended by itself\n/);
    const early = await gone.start([{ die: "no checkout" }]);
    expect(early).toBe("error: Shop: no checkout");
    expect(await setup({ command: [join(base, "missing")] }).start("x")).toMatch(/^error: Shop: .*ENOENT/);
  });
});
