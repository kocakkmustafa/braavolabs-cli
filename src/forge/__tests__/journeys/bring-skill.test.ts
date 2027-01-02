import { afterAll, beforeAll, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT } from "../../exit-codes";
import { builtCli, world, type RunOptions, type World } from "./harness";

let cli: ReturnType<typeof builtCli>, outside: World;
beforeAll(async () => { cli = builtCli(); outside = await world(() => undefined); }, 90_000);
afterAll(async () => { cli?.remove(); await outside?.close(); });

const MD = "---\nname: weekly\ndescription: Writes the weekly report.\nallowed-tools: Bash\n---\n\nRead the notes.\n";
function computer() {
  const c = cli.computer(outside), folder = join(c.home, "project"), dir = join(folder, ".claude", "skills", "weekly");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), MD); writeFileSync(join(dir, "scripts", "run.sh"), "echo");
  const run = (args: string[], o: RunOptions = {}) => c.run(["skills", ...args], { ...o, env: { BRAAVO_SKILL_IMPORT: "1", ...o.env } });
  return { ...c, folder, dir, run, bring: ["bring", "weekly", "--from", "claude", "--dir", folder], store: join(c.home, ".braavo") };
}
const waitingCopies = (store: string) => existsSync(join(store, "skills-waiting")) ? readdirSync(join(store, "skills-waiting")) : [];

it("shows the skill, switches it on after a typed yes, keeps its mark and removes it without a trace; nothing is sent", async () => {
  const c = computer();
  const done = await c.run(c.bring, { answers: [[/with exactly these files\?.*\[y\/N\] /, "yes"]] });
  expect(done.status, done.stderr).toBe(0);
  expect(done.stdout).toContain("scripts: scripts/");
  expect(done.stdout).toContain("permissions it asks for: allowed-tools (Bash)");
  expect(done.stdout).toContain("Read the notes.");
  expect(readdirSync(join(c.store, "skills", "weekly")).sort()).toEqual([".braavo-external.json", "SKILL.md"]);
  expect(waitingCopies(c.store)).toEqual([]);

  // The mark and the way back hold while the switch is off too.
  const off = { env: { BRAAVO_SKILL_IMPORT: "0" } };
  expect((await c.run(["list"], off)).stdout).toContain("[from another folder, not verified] Writes the weekly report.");
  expect(JSON.parse((await c.run(["show", "weekly", "--json"], off)).stdout)).toMatchObject({ name: "weekly", trust: "external-unverified" });
  expect((await c.run(c.bring)).stderr).toContain("already have a skill named weekly");
  expect((await c.run(["remove", "weekly", "--yes"], off)).status).toBe(0);
  expect(readdirSync(join(c.store, "skills"))).toEqual([]);
  expect(waitingCopies(c.store)).toEqual([]);
  expect(outside.calls).toEqual([]);
}, 120_000);

it("without a terminal the copy waits; only a yes that names it switches it on", async () => {
  const c = computer();
  const look = await c.run([...c.bring, "--json"]);
  const { id, waiting, level } = JSON.parse(look.stdout);
  expect([look.status, waiting, level]).toEqual([0, true, "none"]);
  expect(existsSync(join(c.store, "skills"))).toBe(false);
  expect((await c.run([...c.bring, "--yes"])).status).toBe(EXIT.USAGE);
  expect((await c.run(["bring", "--accept", id])).status).toBe(EXIT.CONFIRMATION_REQUIRED);
  expect((await c.run(["bring", "--accept", "0".repeat(64), "--yes"])).status).toBe(EXIT.NOT_FOUND);
  expect(existsSync(join(c.store, "skills"))).toBe(false);
  const plain = await c.run(c.bring);
  expect(plain.stdout).toContain(`braavo skills bring --accept ${id} --yes`);
  const on = await c.run(["bring", "--accept", id, "--yes", "--json"]);
  expect(JSON.parse(on.stdout)).toEqual({ switchedOn: "weekly", dir: expect.stringContaining("weekly"), trust: "external-unverified", copy: id });
  expect(readFileSync(join(c.store, "skills", "weekly", "SKILL.md"), "utf8")).not.toContain("allowed-tools");
}, 120_000);

it("a no, a closed question and --discard leave nothing; the rules can refuse", async () => {
  const c = computer();
  const no = await c.run(c.bring, { answers: [[/\[y\/N\] /, "no"]] });
  expect([no.status, waitingCopies(c.store)]).toEqual([1, []]);
  const { id } = JSON.parse((await c.run([...c.bring, "--json"])).stdout);
  expect((await c.run(["bring", "--discard", id])).status).toBe(0);
  expect(waitingCopies(c.store)).toEqual([]);
  writeFileSync(join(c.dir, "SKILL.md"), MD.replace("name: weekly", "name: other"));
  const refused = await c.run(c.bring, { answers: [[/never/, ""]] });
  expect(refused.status).toBe(EXIT.VERIFICATION_FAILED);
  expect(refused.stderr).toContain("Our rules refuse this skill");
  expect([waitingCopies(c.store), existsSync(join(c.store, "skills"))]).toEqual([[], false]);
}, 120_000);

it("is not there while the switch is off: the same answer as for a word nobody knows", async () => {
  const c = computer(), off = { env: { BRAAVO_SKILL_IMPORT: "true" } };
  const [bring, unknown] = [await c.run(c.bring, off), await c.run(["nonsense"], off)];
  expect([bring.status, bring.stdout, bring.stderr]).toEqual([unknown.status, unknown.stdout, unknown.stderr]);
  expect(readdirSync(c.store)).not.toContain("skills-waiting");
  expect((await c.run(["list"], { env: { BRAAVO_SKILL_IMPORT: "true" }, cwd: c.home })).stdout).toContain("No skills yet");
  expect((await c.run(["--help"], off)).stdout).not.toContain("skills bring");
  expect((await c.run(["--help"])).stdout).toContain("skills bring <name> --from claude|codex");
}, 120_000);
