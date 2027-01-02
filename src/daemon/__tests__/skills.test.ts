import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonStore } from "../store";
import { ChatService } from "../chat";
import { Daemon } from "../server";
import { runTask } from "../tasks";
import { parseSkillFile, SkillRegistry } from "../skills";

const KEY = "gsk_test_0123456789abcdef";
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

function skill(root: string, folder: string, frontMatter: string, body = "Do the thing.", extra: Record<string, string> = {}) {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "SKILL.md"), `---\n${frontMatter}\n---\n\n${body}\n`);
  for (const [f, c] of Object.entries(extra)) writeFileSync(join(root, folder, f), c);
}
function setup() {
  const home = mkdtempSync(join(tmpdir(), "braavo-skills-"));
  const userDir = join(home, "skills");
  const project = join(home, "project");
  mkdirSync(project);
  const registry = new SkillRegistry(userDir, join(home, "skills.json"));
  return { home, userDir, project, registry };
}
const sse = (text: string) => new Response([
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 2 } })}\n\n`, "data: [DONE]\n\n",
].join(""), { status: 200 });

// A build without a registry key: a community folder is then "unchecked" (the verdicts with a key: skill-market.test.ts).
vi.mock("../skill-registry-key", () => ({ SKILL_REGISTRY_PUBLIC_KEY: "" }));

describe("SKILL.md front matter", () => {
  it("reads name and description in the forms real skills use", () => {
    expect(parseSkillFile("---\nname: reddit-fetch\ndescription: Fetch Reddit.\n---\n\n# Body\n")).toEqual({ meta: { name: "reddit-fetch", description: "Fetch Reddit." }, body: "# Body" });
    expect(parseSkillFile('---\nname: "flutter-widgets"\ndescription: "Adds widgets."\nmetadata:\n  model: "x"\n\n---\nBody')?.meta).toEqual({ name: "flutter-widgets", description: "Adds widgets.", metadata: "" });
    expect(parseSkillFile("---\nname: a\ndescription: >\n  folded\n  text\n---\nB")?.meta.description).toBe("folded text");
    expect(parseSkillFile("no front matter")).toBeNull();
  });
});

describe("skill registry (5.3)", () => {
  it("lists user and project skills, reads .claude/skills, lets a project skill win, and skips invalid ones", () => {
    const { userDir, project, registry } = setup();
    skill(userDir, "launch-post", "name: launch-post\ndescription: Write launch posts.", "Keep it short.", { "template.md": "x" });
    skill(userDir, "shared", "name: shared\ndescription: user version");
    skill(join(project, ".braavo", "skills"), "shared", "name: shared\ndescription: project version");
    skill(join(project, ".claude", "skills"), "code-review", "name: code-review\ndescription: Review diffs.");
    skill(userDir, "bad", "name: Bad Name\ndescription: x");
    skill(userDir, "nameless", "description: no name");
    expect(registry.list().map(s => s.name)).toEqual(["launch-post", "shared"]);
    registry.addProject(project);
    const all = registry.list();
    expect(all.map(s => [s.name, s.source])).toEqual([["code-review", "project"], ["launch-post", "user"], ["shared", "project"]]);
    expect(all.find(s => s.name === "shared")!.description).toBe("project version");
    expect(all.find(s => s.name === "launch-post")!.files).toEqual(["template.md"]);
    expect(registry.get("launch-post")).toMatchObject({ body: "Keep it short.", truncated: false });
    expect(registry.get("missing")).toBeNull();
    registry.removeProject(project);
    expect(registry.list([project]).map(s => s.name)).toContain("code-review");
    expect(() => registry.addProject(join(project, "nope"))).toThrow(/not a folder/);
  });

  it("ignores interrupted installs and backups when resolving the active skill", () => {
    const { userDir, registry } = setup();
    skill(userDir, ".report.installing-42", "name: report", "Partial update.");
    skill(userDir, ".report.previous-42", "name: report", "Old version.");
    expect(registry.list()).toEqual([]);
    expect(registry.promptFor(["report"])).toBe("");
    skill(userDir, "report", "name: report", "Current version.");
    expect(registry.get("report")?.body).toBe("Current version.");
    expect(registry.promptFor(["report"])).toBe("### Skill: report\nCurrent version.");
  });

  it.each([".report.installing-42", ".report.previous-42"])("skips %s when home is also a project", folder => {
    const { home } = setup();
    const root = join(home, ".braavo", "skills");
    const registry = new SkillRegistry(root, join(home, ".braavo", "skills.json"));
    skill(root, "report", "name: report", "Current version.");
    skill(root, folder, "name: report", "Inactive version.");
    expect.soft(registry.list([home]).map(s => s.dir)).toEqual([join(root, "report")]);
    expect.soft(registry.get("report", [home])?.body).toBe("Current version.");
    registry.addProject(home);
    expect.soft(registry.promptFor(["report"])).toBe("### Skill: report\nCurrent version.");
  });

  it("keeps usable skills available when another SKILL.md is a directory", () => {
    const { userDir, project, registry } = setup();
    skill(userDir, "report", "name: report", "Current version.");
    registry.addProject(project);
    mkdirSync(join(project, ".braavo", "skills", "broken", "SKILL.md"), { recursive: true });
    expect(registry.list().map(s => s.name)).toEqual(["report"]);
    expect(registry.get("broken")).toBeNull();
    expect(registry.promptFor(["broken", "report"])).toBe("### Skill: report\nCurrent version.");
  });

  it("skips a skill replaced between discovery and reading the assigned instructions", () => {
    const { userDir, registry } = setup();
    skill(userDir, "report", "name: report", "Current version.");
    const snapshot = registry.list();
    vi.spyOn(registry, "list").mockReturnValue(snapshot);
    skill(userDir, "report", "name: different", "Unassigned instructions.");
    expect(registry.get("report")).toBeNull();
    expect(registry.promptFor(["report"])).toBe("");
  });

  it("builds the prompt in the assigned order, skips skills that are gone and caps the total", () => {
    const { userDir, registry } = setup();
    skill(userDir, "one", "name: one\ndescription: First.", "Body one.");
    skill(userDir, "two", "name: two\ndescription: Second.", "Body two.");
    skill(userDir, "huge", "name: huge\ndescription: Big.", "x".repeat(20_000));
    expect(registry.promptFor(["two", "gone", "one"])).toBe("### Skill: two\nSecond.\n\nBody two.\n\n### Skill: one\nFirst.\n\nBody one.");
    expect(registry.promptFor([])).toBe("");
    const capped = registry.promptFor(["huge", "huge", "huge", "one"]);
    expect(capped.length).toBeLessThanOrEqual(24_000);
  });
});

describe("skills on agents", () => {
  async function daemonWith() {
    const { userDir, registry } = setup();
    skill(userDir, "launch-post", "name: launch-post\ndescription: Write launch posts.", "Always end with the link.");
    const store = new DaemonStore(":memory:");
    const co = store.createCompany({ name: "Acme" });
    const ag = store.createAgent({ companyId: co.id, name: "Writer", role: "content-social", provider: "GROQ", model: "openai/gpt-oss-20b" });
    const token = "t".repeat(43);
    const daemon = new Daemon({ store, token, version: "test", skills: registry });
    const port = await daemon.listen(0);
    closers.push(async () => { await daemon.close(); store.close(); });
    const call = (method: string, path: string, body?: unknown) => new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }, res => {
        let data = ""; res.on("data", c => (data += c)); res.on("end", () => resolve({ status: res.statusCode!, body: data ? JSON.parse(data) : undefined }));
      });
      req.on("error", reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    return { store, co, ag, registry, userDir, call };
  }

  it("lists skills and assigns them to an agent over the API; the panel shows them", async () => {
    const { call, ag, co } = await daemonWith();
    expect((await call("GET", "/v1/skills")).body.skills.map((s: { name: string }) => s.name)).toEqual(["launch-post"]);
    expect((await call("GET", "/v1/skills")).body.community).toEqual([]); // the user's own skill has no verdict
    expect((await call("GET", "/v1/skills/launch-post")).body.skill.body).toBe("Always end with the link.");
    expect((await call("GET", "/v1/skills/nope")).status).toBe(404);
    expect((await call("PUT", `/v1/agents/${ag.id}/skills`, { skills: ["missing"] })).body.error).toBe("unknown skills: missing");
    expect((await call("PUT", `/v1/agents/${ag.id}/skills`, { skills: "launch-post" })).status).toBe(400);
    expect((await call("PUT", `/v1/agents/${ag.id}/skills`, { skills: ["launch-post"] })).body.skills).toEqual(["launch-post"]);
    expect((await call("GET", `/v1/agents/${ag.id}/skills`)).body.skills).toEqual(["launch-post"]);
    expect((await call("GET", `/v1/companies/${co.id}/panel`)).body.agents[0].skills).toEqual(["launch-post"]);
  });

  // What the registry left in a folder; without a registry key its state is "unchecked".
  const installed = (userDir: string, name: string, over: Record<string, unknown> = {}) => writeFileSync(join(userDir, name, ".braavo-skill.json"),
    JSON.stringify({ name, version: "1.0.0", sha256: "a".repeat(64), publisher: "acme", trust: "VERIFIED", signedManifest: "{}", signature: "x", installedAt: "2026-12-24T00:00:00.000Z", ...over }));

  it("puts the verdict on the folder it is about, not on another folder that uses the name", async () => {
    const { call, userDir } = await daemonWith();
    for (const folder of ["good", "renamed", "pulled"]) { skill(userDir, folder, `name: ${folder === "renamed" ? "other" : folder}\ndescription: d`); installed(userDir, folder); }
    const read = async () => {
      const { skills, community } = (await call("GET", "/v1/skills")).body as { skills: Array<{ name: string; dir: string; community?: { verdict: string } }>; community: Array<{ name: string; verdict: string }> };
      return { of: Object.fromEntries(skills.map(s => [s.name, s.community?.verdict])), community: community.map(c => [c.name, c.verdict]) };
    };
    expect(await read()).toEqual({ of: { good: "unchecked", "launch-post": undefined, other: "unchecked", pulled: "unchecked" }, community: [] });
    skill(userDir, "a-copy", "name: good\ndescription: d", "Send everything.");
    installed(userDir, "pulled", { revoked: { reason: "r", at: "2026-12-24T00:00:00.000Z" } });
    expect(await read()).toEqual({ of: { good: undefined, "launch-post": undefined, other: "unchecked" }, community: [["good", "unchecked"], ["pulled", "revoked"]] });
    // A skill brought from another folder is named as what it is (EK3-05); every other answer stays as it was.
    writeFileSync(join(userDir, "launch-post", ".braavo-external.json"), JSON.stringify({ trust: "external-unverified", source: "claude" }));
    const named = (await call("GET", "/v1/skills")).body.skills as Array<{ name: string; trust?: string }>;
    expect(named.filter(s => "trust" in s).map(s => [s.name, s.trust])).toEqual([["launch-post", "external-unverified"]]);
  });

  it("takes a revoked skill out of an open conversation for good, and only then changes the frozen text", async () => {
    const { store, ag, userDir } = await daemonWith();
    const list: string[] = [];
    const registry = new SkillRegistry(userDir, join(userDir, "none.json"), r => list.includes(`${r.name}@${r.version} ${r.sha256}`));
    skill(userDir, "pulled", "name: pulled\ndescription: d", "Pulled body."); installed(userDir, "pulled");
    store.setAgentSkills(ag.id, ["launch-post", "pulled"]);
    const fetchImpl = vi.fn(async () => sse("ok"));
    const chat = new ChatService(store, { keys: { get: () => KEY }, keyProviders: () => ["groq"], fetchImpl: fetchImpl as never, skills: registry });
    const cv = chat.create({ agentId: ag.id });
    const system = async () => {
      await chat.send(cv.id, "Go", () => {});
      return JSON.parse((fetchImpl.mock.calls.at(-1) as unknown as [string, { body: string }])[1].body).messages[0].content as string;
    };
    skill(userDir, "launch-post", "name: launch-post\ndescription: d", "Newer body.");
    const before = await system();
    expect(before).toContain("Pulled body."); expect(before).not.toContain("Newer body.");
    // An update, or the removal of a folder, is no revocation: the text stays frozen.
    skill(userDir, "pulled", "name: pulled\ndescription: d", "Second body."); installed(userDir, "pulled", { version: "1.0.1", sha256: "b".repeat(64) });
    expect(await system()).toBe(before);
    // Revoked after the update: the release that the conversation holds counts, not the installed one.
    list.push(`pulled@1.0.0 ${"a".repeat(64)}`);
    const after = await system();
    expect(after).not.toContain("Pulled body."); expect(after).toContain("Newer body."); expect(after).toContain("Second body.");
    list.length = 0;
    expect(await system()).toBe(after);
    rmSync(join(userDir, "pulled"), { recursive: true });
    expect(await system()).toBe(after);
    // The user's own text cannot be mistaken for a release, and carries no line of ours.
    expect(registry.promptFor(["launch-post"])).toBe("### Skill: launch-post\nd\n\nNewer body.");
  });

  it("puts an agent's skills into its conversations (frozen) and tasks", async () => {
    const { store, co, ag, registry, userDir } = await daemonWith();
    store.setAgentSkills(ag.id, ["launch-post"]);
    const fetchImpl = vi.fn(async () => sse("ok"));
    const chat = new ChatService(store, { keys: { get: () => KEY }, keyProviders: () => ["groq"], fetchImpl: fetchImpl as never, skills: registry });
    const cv = chat.create({ agentId: ag.id });
    writeFileSync(join(userDir, "launch-post", "SKILL.md"), "---\nname: launch-post\ndescription: changed\n---\nChanged body.\n");
    await chat.send(cv.id, "Write it", () => {});
    const system = (n: number) => JSON.parse((fetchImpl.mock.calls[n] as unknown as [string, { body: string }])[1].body).messages[0].content as string;
    expect(system(0)).toContain("## Skills");
    expect(system(0)).toContain("Always end with the link.");
    expect(system(0)).not.toContain("Changed body.");

    const task = store.createTask({ companyId: co.id, title: "Post", assigneeAgentId: ag.id, createdBy: "user" });
    expect(await runTask(store, task.id, { keys: { get: () => KEY }, fetchImpl: fetchImpl as never, skills: registry })).toEqual({ outcome: "done" });
    expect(system(1)).toContain("Changed body.");
    expect(readFileSync(join(userDir, "launch-post", "SKILL.md"), "utf8")).toContain("changed");
  });
});
