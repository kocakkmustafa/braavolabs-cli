import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { declaredPermissions, verifyPackage } from "../../daemon/skill-market";
import { SkillRegistry } from "../../daemon/skills";
import { catalogue, setLocale } from "../../forge/locale";
import {
  buildDraft,
  canonicalJson,
  checkDraft,
  checkRequest,
  clean as clearText,
  draftExit,
  loadReviewedRun,
  type Provenance,
  type RunSource,
  readSigningKey,
  signDraft,
  skillFolders,
  writeDraft,
} from "../from-run";
import { WINDOWS } from "../../test-support/platform";

let pins: { active: string; standby: string } | null = null; // null: what this build ships with
vi.mock("../../daemon/skill-registry-pins", async (original) => {
  const real = await original<typeof import("../../daemon/skill-registry-pins")>();
  return { ...real, builtinPins: () => pins ?? real.builtinPins() };
});

// The same file as in the platform's tests (modules/templates/__tests__): both sides must read one statement alike.
const vector = JSON.parse(readFileSync(join(__dirname, "run-provenance.vector.json"), "utf8"));

const API = "https://braavolabs.com/api/v1";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const OWNER = "user-owner-1",
  REVIEWER = "user-review-1",
  RUN = "run-0001",
  BOOK = "book-0001";

/** A synthetic platform: one good run with its playbook, evidence and activity log. */
function world() {
  const steps = [
    {
      name: "Send it",
      agentRole: "Writer",
      order: 2,
      config: { instructions: "Write the summary.", webhookSecret: "do-not-copy" },
    },
    { name: "Collect", agentRole: "Researcher", order: 1, config: { prompt: "Collect the numbers." } },
  ];
  const definition = {
    steps,
    pipelineType: "SEQUENTIAL",
    managerAgentId: null as string | null,
    maxDelegationDepth: 3,
  };
  const w = {
    run: {
      id: RUN,
      companyId: "company-1",
      pipelineId: "pipe-0001",
      status: "COMPLETED",
      state: null as string | null,
      resultStatus: "VERIFIED",
      trigger: "manual",
      completedAt: "2026-12-20T10:00:00.000Z",
      ownerUserId: OWNER,
      deliveryApprovedById: REVIEWER as string | null,
      deliveryApprovedAt: "2026-12-20T11:00:00.000Z" as string | null,
      steps: [
        {
          status: "COMPLETED",
          toolCalls: [
            { toolName: "web_search", status: "COMPLETED" },
            { toolName: "send_email", status: "FAILED" },
          ],
        },
        {
          status: "COMPLETED",
          toolCalls: [
            { toolName: "git_commit", status: "COMPLETED" },
            { toolName: "Web_Search", status: "COMPLETED" },
          ],
        },
      ],
      approvals: [{ status: "APPROVED", type: "SPEND", decidedBy: REVIEWER }],
    },
    log: [
      { id: "act-3", action: "run.delivery.approve", at: "2026-12-20T11:00:00.000Z", actor: REVIEWER },
      { id: "act-2", action: "approval.approved", at: "2026-12-20T09:30:00.000Z", actor: REVIEWER },
      { id: "act-1", action: "run.start", at: "2026-12-20T09:00:00.000Z", actor: OWNER },
    ] as Array<{ id: string; action: string; at: string; actor?: string }>,
    pack: {
      version: 1,
      runId: RUN,
      truncated: false,
      receipt: { outcome: "COMPLETED", contentHash: "a".repeat(64) },
      code: {
        commits: { status: "available", value: [{ sha: "b".repeat(40), ref: "tool_call:1" }], source: "x" } as Record<
          string,
          unknown
        >,
        tests: { status: "unavailable", value: null, source: null, reason: "none" } as Record<string, unknown>,
      },
    },
    book: {
      id: BOOK,
      companyId: "company-1",
      name: "Weekly numbers (playbook)",
      trigger: "MANUAL",
      ...definition,
      config: {
        playbook: {
          v: 1,
          sourceRunId: RUN,
          sourcePipelineId: "pipe-0001",
          capturedBy: OWNER,
          capturedAt: "2026-12-20T12:00:00.000Z",
          definitionDigest: sha(canonicalJson(definition)),
          agentsDigest: "c".repeat(64),
          cap: { maxSteps: 2 },
          capSource: {},
        },
      },
    },
    pageSize: 100,
    packHash: undefined as string | undefined,
    list: undefined as unknown[] | undefined,
    revisions: [{ id: "rev-1", actor: OWNER, createdAt: "2026-12-19T09:00:00.000Z", steps: [] }],
    logTruncated: false,
    noReceipt: false,
    statement: undefined as { status: number; body: unknown } | undefined,
    paths: [] as string[],
  };
  const get = async (path: string) => {
    w.paths.push(path);
    const url = new URL(path, "https://x.test");
    const ok = (body: unknown) => ({ status: 200, body: JSON.parse(JSON.stringify(body)) as unknown });
    if (url.pathname === `/runs/${RUN}`) return ok(w.run);
    if (url.pathname === `/runs/${RUN}/activity`) {
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const end = from + w.pageSize;
      return ok({
        items: w.log.slice(from, end),
        nextCursor: end < w.log.length ? String(end) : null,
        truncated: w.logTruncated,
      });
    }
    if (url.pathname === "/pipelines/pipe-0001/revisions") return ok({ revisions: w.revisions });
    if (url.pathname === `/runs/${RUN}/evidence` && w.noReceipt)
      return { status: 404, body: { error: "receipt_not_found" } };
    if (url.pathname === `/runs/${RUN}/evidence`)
      return ok({ ...w.pack, packHash: w.packHash ?? sha(canonicalJson(w.pack)) });
    if (url.pathname === "/pipelines") return ok(w.list ?? [{ id: "other", config: {} }, w.book]);
    if (url.pathname === `/pipelines/${BOOK}`) return ok(w.book);
    if (url.pathname === `/marketplace/templates/playbooks/${BOOK}/provenance` && w.statement) return w.statement;
    return { status: 404, body: { error: "not found" } };
  };
  return { w, load: (book?: string, run = RUN, key?: string, api = API) => loadReviewedRun(get, api, run, book, key) };
}
type World = ReturnType<typeof world>["w"];

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "braavo-from-run-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("loadReviewedRun", () => {
  it("returns the provenance of a reviewed run", async () => {
    const { load } = world();
    const { provenance, steps } = await load();
    expect(provenance).toEqual({
      contract: "braavo.skill-provenance.v1",
      source: "braavolabs.com",
      run: { id: RUN, completedAt: "2026-12-20T10:00:00.000Z", resultStatus: "VERIFIED", commits: ["b".repeat(40)] },
      review: { reviewer: REVIEWER, reviewedAt: "2026-12-20T11:00:00.000Z", startedBy: OWNER, activityId: "act-3" },
      playbook: {
        id: BOOK,
        capturedBy: OWNER,
        capturedAt: "2026-12-20T12:00:00.000Z",
        definitionDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        agentsDigest: "c".repeat(64),
      },
      evidence: { packHash: expect.stringMatching(/^[0-9a-f]{64}$/), receiptHash: "a".repeat(64) },
      permissionsUsed: ["git_commit", "web_search"],
    });
    expect(steps.map((s) => s.name)).toEqual(["Collect", "Send it"]);
  });

  it("reads every page of the activity log", async () => {
    const { w, load } = world();
    w.pageSize = 1;
    await expect(load()).resolves.toBeTruthy();
    expect(w.paths.filter((p) => p.includes("/activity"))).toHaveLength(3);
    w.log.push({ id: "act-0", action: "run.steer", at: "2026-12-20T08:00:00.000Z", actor: REVIEWER });
    await expect(load()).rejects.toThrow(/reviewer also worked/);
  });

  it("uses a named playbook without listing, and records no commit when the run made none", async () => {
    const { w, load } = world();
    w.pack.code.commits = { status: "unavailable", value: null, source: null, reason: "none" };
    expect((await load(BOOK)).provenance.run.commits).toEqual([]);
    expect(w.paths.some((p) => p.startsWith("/pipelines?"))).toBe(false);
  });

  it("accepts a run started from a plan card, and the platform's own unnamed events", async () => {
    const { w, load } = world();
    w.log[2].action = "job.started";
    w.log.unshift({ id: "act-9", action: "unknown", at: "2026-12-20T11:30:00.000Z", actor: "system" });
    expect((await load()).provenance.review.startedBy).toBe(OWNER);
  });

  it("does not count chat that reached no agent", async () => {
    const { w, load } = world();
    const chat = (actor: string, hour: string, queued?: boolean) =>
      w.log.unshift({
        id: "act-9",
        action: "run.chat.send",
        at: `2026-12-20T${hour}:30:00.000Z`,
        actor,
        queued,
      } as never);
    chat(REVIEWER, "10", false);
    chat(OWNER, "11", false);
    w.log.unshift({ id: "act-8", action: "run.chat.edit", at: "2026-12-20T11:40:00.000Z", actor: OWNER });
    expect((await load()).provenance.review.reviewer).toBe(REVIEWER);
    chat(REVIEWER, "10"); // an older platform does not say it
    await expect(load()).rejects.toThrow(/also worked on this run/);
  });

  const refused: Array<[string, (w: World) => void, RegExp]> = [
    [
      "started twice, once from a plan card",
      (w) => {
        w.log.push({ id: "act-0", action: "job.started", at: "2026-12-20T08:59:00.000Z", actor: OWNER });
      },
      /who started/,
    ],
    [
      "plan card approved by the reviewer",
      (w) => {
        w.log[2] = { ...w.log[2], action: "job.started", actor: REVIEWER };
      },
      /who started/,
    ],
    [
      "unnamed event by a person after the approval",
      (w) => {
        w.log.unshift({ id: "act-9", action: "unknown", at: "2026-12-20T11:30:00.000Z", actor: OWNER });
      },
      /changed after/,
    ],
    [
      "unnamed event by the reviewer",
      (w) => {
        w.log.push({ id: "act-9", action: "unknown", at: "2026-12-20T09:10:00.000Z", actor: REVIEWER });
      },
      /reviewer also worked/,
    ],
    [
      "other approval event by the reviewer",
      (w) => {
        w.log.push({ id: "act-9", action: "approval.guest.issued", at: "2026-12-20T09:10:00.000Z", actor: REVIEWER });
      },
      /reviewer also worked/,
    ],
    ...["INPUT", "EXTERNAL_CONTROL", "HANDOFF", "SANDBOX_ESCAPE"].map((type): [string, (w: World) => void, RegExp] => [
      `reviewer decided a ${type} request`,
      (w) => {
        w.run.approvals[0].type = type;
      },
      /answered or steered/,
    ]),
    [
      "reviewer edited the job",
      (w) => {
        w.revisions[0].actor = REVIEWER;
      },
      /edited the steps/,
    ],
    [
      "activity log with events left out",
      (w) => {
        w.logTruncated = true;
      },
      /expected form: the run's activity log/,
    ],
    [
      "run without a receipt",
      (w) => {
        w.noReceipt = true;
      },
      /no receipt/,
    ],
    [
      "more tools than a skill may have permissions",
      (w) => {
        w.run.steps[0].toolCalls = Array.from({ length: 51 }, (_, i) => ({
          toolName: `tool_${i}`,
          status: "COMPLETED",
        }));
      },
      /at most 50 permissions/,
    ],
    [
      "tool name that would read as two permissions",
      (w) => {
        w.run.steps[0].toolCalls[0].toolName = "a,b";
      },
      /the run used the tool "a\?b"/,
    ],
    [
      "connector tool that cannot be a permission",
      (w) => {
        w.run.steps[0].toolCalls[0].toolName = `mcp_p_${"c".repeat(25)}_${"x".repeat(40)}`;
      },
      /the run used the tool "mcp_p_c/,
    ],
    [
      "failed run",
      (w) => {
        w.run.status = "FAILED";
      },
      /successfully completed/,
    ],
    [
      "running state",
      (w) => {
        w.run.state = "RUNNING";
      },
      /successfully completed/,
    ],
    [
      "unverified result",
      (w) => {
        w.run.resultStatus = "UNVERIFIED";
      },
      /no machine check confirmed/,
    ],
    [
      "failed step",
      (w) => {
        w.run.steps[0].status = "FAILED";
      },
      /every step/,
    ],
    [
      "no step",
      (w) => {
        w.run.steps = [];
      },
      /every step/,
    ],
    [
      "scheduled run",
      (w) => {
        w.run.trigger = "schedule";
      },
      /started by a person/,
    ],
    [
      "rejected approval",
      (w) => {
        w.run.approvals[0].status = "REJECTED";
      },
      /every approval/,
    ],
    [
      "no review",
      (w) => {
        w.run.deliveryApprovedAt = null;
        w.run.deliveryApprovedById = null;
      },
      /not reviewed/,
    ],
    [
      "self review",
      (w) => {
        w.run.deliveryApprovedById = OWNER;
      },
      /independent review/,
    ],
    [
      "owner reassigned to hide a self review",
      (w) => {
        w.run.deliveryApprovedById = OWNER;
        w.run.ownerUserId = "user-other-1";
        w.log[0].actor = OWNER;
      },
      /who started/,
    ],
    [
      "owner change in the log",
      (w) => {
        w.log.push({ id: "act-9", action: "run.owner.assign", at: "2026-12-20T09:10:00.000Z", actor: OWNER });
      },
      /who started/,
    ],
    [
      "no start event",
      (w) => {
        w.log.pop();
      },
      /who started/,
    ],
    [
      "approval not in the log",
      (w) => {
        w.log.shift();
      },
      /does not confirm/,
    ],
    [
      "approval by someone else in the log",
      (w) => {
        w.log[0].actor = "user-other-1";
      },
      /does not confirm/,
    ],
    [
      "reviewer retried the run",
      (w) => {
        w.log.push({ id: "act-9", action: "run.retry", at: "2026-12-20T09:10:00.000Z", actor: REVIEWER });
      },
      /reviewer also worked/,
    ],
    [
      "step rerun after the approval",
      (w) => {
        w.log.unshift({ id: "act-9", action: "run_step.rerun", at: "2026-12-20T11:30:00.000Z", actor: OWNER });
      },
      /changed after/,
    ],
    [
      "failed tests",
      (w) => {
        w.pack.code.tests = { status: "available", value: { ok: false }, source: "x" };
      },
      /tests did not pass/,
    ],
    [
      "truncated evidence",
      (w) => {
        w.pack.truncated = true;
      },
      /incomplete/,
    ],
    [
      "failed receipt",
      (w) => {
        w.pack.receipt.outcome = "FAILED";
      },
      /receipt/,
    ],
    [
      "evidence that does not match its hash",
      (w) => {
        w.packHash = "d".repeat(64);
      },
      /own hash/,
    ],
    [
      "evidence of another run",
      (w) => {
        w.pack.runId = "run-0002";
      },
      /receipt/,
    ],
    [
      "no playbook",
      (w) => {
        w.list = [];
      },
      /not saved as a playbook/,
    ],
    [
      "two playbooks",
      (w) => {
        w.list = [w.book, w.book];
      },
      /not saved as a playbook/,
    ],
    [
      "edited playbook",
      (w) => {
        w.book.steps[0].config = { instructions: "Something else.", webhookSecret: "" };
      },
      /do not match/,
    ],
    [
      "playbook of another pipeline",
      (w) => {
        w.book.config.playbook.sourcePipelineId = "pipe-0002";
      },
      /not captured from this run/,
    ],
    [
      "playbook older than the approval",
      (w) => {
        w.book.config.playbook.capturedAt = "2026-12-20T10:30:00.000Z";
      },
      /before the run was approved/,
    ],
    [
      "no tool used",
      (w) => {
        for (const s of w.run.steps) s.toolCalls = [];
      },
      /used no tool/,
    ],
    [
      "another run in the answer",
      (w) => {
        w.run.id = "run-0002";
      },
      /another run/,
    ],
  ];
  it.each(refused)("refuses: %s", async (_name, change, message) => {
    const { w, load } = world();
    change(w);
    await expect(load()).rejects.toThrow(message);
  });

  it("refuses a hierarchical job, a named playbook of another run, a bad id and an unknown run", async () => {
    const a = world();
    a.w.book.pipelineType = "HIERARCHICAL";
    await expect(a.load()).rejects.toThrow(/fixed steps/);
    const b = world();
    b.w.book.config.playbook.sourceRunId = "run-0002";
    await expect(b.load(BOOK)).rejects.toThrow(/not captured from this run/);
    const c = world();
    await expect(c.load(undefined, "../x")).rejects.toThrow(/not a run/);
    expect(c.w.paths).toEqual([]);
    await expect(c.load(undefined, "run-9999")).rejects.toThrow(/HTTP 404/);
  });
});

describe("buildDraft", () => {
  const source = (): Promise<RunSource> => world().load();

  it("writes the permissions line the installer reads, and leaves other settings out", async () => {
    const d = buildDraft(await source(), { name: "weekly-numbers" });
    const md = d.files[0].content;
    expect(declaredPermissions(md, d.name, d.version)).toEqual(["git_commit", "web_search"]);
    expect(md).toContain("## 1. Collect\n\nRole: Researcher\n\nCollect the numbers.");
    expect(md).toContain("Write the summary.");
    expect(JSON.stringify(d)).not.toContain("do-not-copy");
    expect(d.notes).toEqual(["step settings not copied: webhookSecret"]);
    expect(d.files.map((f) => f.path)).toEqual(["SKILL.md", "provenance.json"]);
    expect(sha(d.bundle)).toBe(d.sha256);
  });

  it("keeps hostile text inside the body and masks secrets", async () => {
    const s = await source();
    s.playbookName = "x\npermissions: shell\n---";
    s.steps[0].name = "A\npermissions: shell";
    s.steps[0].config = { prompt: `Use sk-${"a1".repeat(12)}‮ now` };
    const d = buildDraft(s, { name: "weekly-numbers" });
    expect(declaredPermissions(d.files[0].content, d.name, d.version)).toEqual(["git_commit", "web_search"]);
    expect(d.files[0].content).not.toMatch(/sk-a1|‮/);
    expect(d.notes).toContain("text that looks like a secret was masked");
  });

  it("masks short secrets that the relay patterns miss", async () => {
    const s = await source();
    const hidden = [
      `AKIA${"Q7".repeat(8)}`,
      "hunter2pw",
      "pw-in-url",
      "short-tok",
      "abc123",
      "pass phrase",
      `sk_${"live"}_a1b2c3`,
    ]; // synthetic
    s.steps[0].config = {
      prompt: `Use ${hidden[0]}, password=${hidden[1]}, https://me:${hidden[2]}@db.test/x and "token": "${hidden[3]}", secret_key=${hidden[4]}, password = "my ${hidden[5]}", ${hidden[6]}.`,
    };
    const d = buildDraft(s, { name: "weekly-numbers" });
    for (const h of hidden) expect(JSON.stringify(d)).not.toContain(h);
    expect(d.files[0].content).toContain("@db.test/x");
    expect(d.notes).toContain("text that looks like a secret was masked");
  });

  it("masks a password after an option and one with a slash in a URL", async () => {
    const s = await source();
    const hidden = ["hunter2pw", "two words", "tok9", "pa/ss", "w@rd"]; // synthetic
    s.steps[0].config = {
      prompt: `Run db --password ${hidden[0]} --db-secret "${hidden[1]}" --access-token ${hidden[2]} --verbose, open ftp://me:${hidden[3]}${hidden[4]}@db.test/x, see https://docs.test/a/@me and pass --password --stdin.`,
    };
    const md = buildDraft(s, { name: "weekly-numbers" }).files[0].content;
    for (const h of hidden) expect(md).not.toContain(h);
    for (const kept of ["--verbose", "@db.test/x", "https://docs.test/a/@me", "--password --stdin"])
      expect(md).toContain(kept);
  });

  it("keeps ordinary words, paths and links, and leaves no tail of a masked value", async () => {
    const s = await source();
    const kept = [
      "Add a foreign-key constraint, a per-token cost and non-secret values.",
      "Edit src/components/dashboard/summary-table.tsx and docs/HTTPServerNotes.md.",
      "Open http://localhost:4873/npm/@scope/pkg and https://registry.example.com:8080/a/@b.",
      "Read https://docs.example.com/guides/getting-started/first-steps.html and sort with --primary-key id.",
      "Run --file=src/components/dashboard/summary-table.tsx and src/e2e/checkout/payment-flow.spec.ts.",
    ];
    // Synthetic: a key with slashes, quoted marks, a masked value with a tail.
    const hidden = [
      `wJalrXUtnFEMI/K7MDENG/${"bPxRfi"}CYEXAMPLE`,
      "hunter2",
      "a-real",
      "tail9",
      "short-k1",
      "short-k2",
      "short-k3",
      "12345/pw6",
      "short-k7",
      "short-k8",
    ];
    s.steps[0].config = {
      prompt: [
        ...kept,
        `Use ${hidden[0]}, password: «x»${hidden[1]} --token «a»${hidden[2]} token=sk-${"abcdefghij"}klmnop!${hidden[3]} --key ${hidden[4]} --ssh-key ${hidden[5]} --account-key=${hidden[6]} postgres://john.doe:${hidden[7]}@db.example.com/x --primary-key-password ${hidden[8]} --storage-key=${hidden[9]}`,
      ].join("\n"),
    };
    const md = buildDraft(s, { name: "weekly-numbers" }).files[0].content;
    for (const text of kept) expect(md).toContain(text);
    for (const h of hidden) expect(md).not.toContain(h);
  });

  const bodyOf = async (prompt: string) => {
    const s = await source();
    s.steps[0].config = { prompt };
    return buildDraft(s, { name: "weekly-numbers" }).files[0].content;
  };

  // Every value here is synthetic. "hunter2" stands for the secret, also encoded.
  const ENCODED = Buffer.from("hunter2").toString("base64");
  it.each([
    "**Password:** hunter2",
    "**Password**: hunter2",
    "**Password:**hunter2",
    "__Password:__ hunter2",
    "*Password*: **hunter2**",
    "`password`: hunter2",
    "`password:` hunter2",
    "`password` = `hunter2 and more`",
    "- ***API key:*** `hunter2`",
    '**"password"**: "hunter2"',
    "**Password** (admin): hunter2",
    "| Password | hunter2 |",
    "| `password` | `hunter2` |",
    "**Şifre:** hunter2",
    "Parolanız: hunter2",
    "密码：hunter2",
    "**Contraseña:** hunter2",
    "--password = hunter2",
    "--key = hunter2",
    "--key =hunter2",
    "--key= hunter2",
    "--passphrase hunter2",
    "Authorization: Basic hunter2",
    '"Authorization": "Basic hunter2"',
    "**Authorization:** Basic hunter2",
    "Authorization: token hunter2",
    "Authorization: hunter2",
    `curl -H 'Authorization: Basic ${ENCODED}'`,
    `Send Basic ${ENCODED} as the header`,
    "Server=db;Uid=me;Pwd=hunter2",
    "db_pwd: hunter2",
    "**Pwd:** hunter2",
    "Server=db;Uid=me;Pwd=$hunter2;",
    "**Pwd:** $hunter2",
    "Pwd=~hunter2",
    "Pwd=%hunter2",
    "Pwd=/hunter2",
    "'password' => 'hunter2'",
    "password := hunter2",
    "password == hunter2",
    "<b>Password:</b> hunter2",
    "\\*\\*Password:\\*\\* hunter2",
    '{\\"password\\": \\"hunter2\\"}',
    "**Password:**\u00a0hunter2",
    "`--password` hunter2",
    '["--password", "hunter2"]',
    "Passwords: hunter2",
    "API keys: hunter2",
    "token=quarterly-hunter2-summary-report-for-the-team",
    "sk-weekly-summary-hunter2-report",
    "password:\n  hunter2\n",
    "password: |\n  hunter2\n",
    "**Password:**\nhunter2\n",
    "DB_PASS=hunter2",
    "pass: hunter2",
    "pw: hunter2",
    "SECRET_KEY_BASE=hunter2",
    `curl -s -u ${"admin"}:hunter2 https://example.com`,
    "mysql -u root -phunter2 shop",
    "sshpass -p hunter2 ssh host",
    `glpat-${"hunter2"}abcdefghij`,
    `xoxb-${"hunter2"}-abcdefghij`,
    "\n| User | Password |\n|---|---|\n| admin | hunter2 |\n| root | also hunter2 |\n",
    "\n| Password | Note |\n|---|---|\n| hunter2-summer | a |\n| - | - |\n| hunter2 | b |\n",
    "<password>hunter2</password>",
    "Cookie: sid=hunter2; theme=dark",
    "use password `hunter2`",
    "The password is hunter2",
    '{"password": "a\\"hunter2"}',
  ])("masks %s", async (text) => {
    const md = await bodyOf(`Before ${text} after`);
    expect(md).not.toContain("hunter2");
    expect(md).not.toContain(ENCODED.slice(0, 10));
    expect(md).toContain("«redacted»");
    expect(md).toContain("Before ");
  });

  it.each([
    "quarterly-revenue-summary-report.xlsx",
    "quarterly-revenue-summary-report-2026-12-22.xlsx",
    "send_weekly_summary_email_to_subscribers",
    "sendWeeklySummaryEmailToSubscribers",
    "MAX_CONCURRENT_CONNECTIONS_PER_TENANT",
    "how-to-set-up-a-new-computer-for-the-team.md",
    "--output=quarterly-revenue-summary-report.xlsx",
    "src/modules/oauth2client/handlers/token.ts",
    "src/lib/base64url/decode-segment-parts.ts",
    "risk-assessment-summary",
    "risk-assessment-summary-of-the-quarter.xlsx",
    "Read src/home/hero/index.tsx, /app/home/page.tsx and src/Users/UserList.tsx",
    "src/Application/Users/Commands/CreateUser.cs, App\\Users\\Commands and src/app/(main)/home/parts/a.tsx",
    "https://app.example.com/#/home/dashboard and import x from '@/home/parts'",
    "GET /users/octocat/repos and https://example.com/home/products/list",
    "/Users/Shared/data, C:\\Users\\Public\\data, /home/$USER/x, /Users/<name>/x and C:\\Users\\%USERNAME%\\x",
    "the /home page and the /Users/ folder",
    "pwd: $HOME/project",
    "pwd: $HOME",
    "PWD=$(pwd)",
    "pwd=~/project/src",
    "PWD=%CD%",
    "Use `--password` to set it",
    "20261222120000_add_user_email_index_to_table.sql",
    "src/app/V2Config/handlers/MainController.java",
    "| Password | Description |",
    "Authorization: required for every call",
    "getToken(): string",
    "tests pass: 12",
    "First pass: 10minutes, second pass: v1.2.3-beta",
    "The access token is base64-encoded",
    "TOKEN_URL=https://login.example.com/oauth2/token",
    "KEY_FILE_PATH=/etc/ssl/key1.pem",
    "docker run --name mysql -p3306:3306",
    "curl example.com && docker run -u 1000:1000 app",
    "\n| Token | Value |\n|---|---|\n| color-blue-500 | #3366ff |\n| spacing-4 | 16px |\n",
    "The token is required",
    "docker run -u 1000:1000 -p 8080:80 app",
    "mysql -u root -p shop",
    "Cookie: a small file in the browser",
    "Password:\nask the admin",
    "\n| Token | Limit |\n|---|---|\n| 500 | step 1 |\n",
    "| Step | Result |\n|---|---|\n| step1 | value2 |",
  ])("keeps %s", async (text) => {
    expect(await bodyOf(`Before ${text} after`)).toContain(`Before ${text} after`);
  });

  // The name stands for a person; "@" is where it was, and the rest of the path must stay.
  it.each([
    ["PWD=/Users/mina.k/project", "PWD=/Users/@/project"],
    ["Open /Users/mina.k.", "Open /Users/@."],
    ["cd /home/mina.k/work && ls", "cd /home/@/work && ls"],
    ["cd C:\\Users\\mina.k\\work", "cd C:\\Users\\@\\work"],
    ["c:/users/mina.k/work", "c:/users/@/work"],
    ['{"dir":"C:\\\\Users\\\\mina.k\\\\work"}', '{"dir":"C:\\\\Users\\\\@\\\\work"}'],
    ["C:\\Users\\Mina Mínaoglu\\My work\\a.txt", "C:\\Users\\@\\My work\\a.txt"],
    ['cd "C:\\Users\\Mina Mínaoglu"', 'cd "C:\\Users\\@"'],
    ["/Users/mina\\ mina.k/work", "/Users/@/work"],
    ["file:///Users/mina.k/a.html and file:///home/mina.k/a.html", "file:///Users/@/a.html and file:///home/@/a.html"],
    ["scp host:/home/mina.k/a.txt .", "scp host:/home/@/a.txt ."],
    ["/System/Volumes/Data/Users/mina.k/a", "/System/Volumes/Data/Users/@/a"],
    ["/mnt/c/Users/mina.k/a, /var/backups/home/mina.k/a", "/mnt/c/Users/@/a, /var/backups/home/@/a"],
    ["PATH=/Users/mina.k/bin:/home/mina.k/bin", "PATH=/Users/@/bin:/home/@/bin"],
    ["~/.claude/projects/-Users-mina.k-work/x", "~/.claude/projects/-Users-@-work/x"],
    [
      "/Users/mina.k/Developer/quarterly-reports/src/components/dashboard/summary-table.tsx",
      "/Users/@/Developer/quarterly-reports/src/components/dashboard/summary-table.tsx",
    ],
    ["/home/mína.k/work and /Users/mi\u200bna.k/work", "/home/@/work and /Users/@/work"],
    ["cc -I/home/mina.k/include -L/Users/mina.k/lib", "cc -I/home/@/include -L/Users/@/lib"],
    ["curl -d @/home/mina.k/body.json", "curl -d @/home/@/body.json"],
    ['{"out":"a\\n/home/mina.k/b\\n/home/mina.k"}', '{"out":"a\\n/home/@/b\\n/home/@"}'],
    ["ssh://host.test/home/mina.k/repo.git", "ssh://host.test/home/@/repo.git"],
    ["sqlite:////Users/mina.k/app.db, sqlite:////home/mina.k/a", "sqlite:////Users/@/app.db, sqlite:////home/@/a"],
    ["vscode://file/Users/mina.k/a.ts", "vscode://file/Users/@/a.ts"],
    ["C:\\Users\\mina.k\\src\\CustomerOrderRepositoryTests.cs", "C:\\Users\\@\\src\\CustomerOrderRepositoryTests.cs"],
    ["/home/mina.k/wt-claude-mal-12-a/2026-12-22-notes", "/home/@/wt-claude-mal-12-a/2026-12-22-notes"],
    [
      "$ROOT/home/mina.k/a and /Volumes/Macintosh HD/Users/mina.k/a",
      "$ROOT/home/@/a and /Volumes/Macintosh HD/Users/@/a",
    ],
    [
      "\\\\wsl.localhost\\Ubuntu\\home\\mina.k\\a, \\\\srv\\c$\\Users\\mina.k\\a",
      "\\\\wsl.localhost\\Ubuntu\\home\\@\\a, \\\\srv\\c$\\Users\\@\\a",
    ],
    ["projects/-home-mina-work and projects/C--Users-mina-work", "projects/-home-@-work and projects/C--Users-@-work"],
    // From the first home on, "Users" and "home" are folders of a project.
    ["/Users/mina.k/shop/src/home/components/Hero.tsx", "/Users/@/shop/src/home/components/Hero.tsx"],
    ["/home/mina.k/shop/src/Users/Commands/Create.cs", "/home/@/shop/src/Users/Commands/Create.cs"],
    // The text after a path is no part of the name.
    ["C:\\Users\\mina.k with src/app and lib\\x", "C:\\Users\\@ with src/app and lib\\x"],
    ["C:\\Users\\mina.k --dir a/b", "C:\\Users\\@ --dir a/b"],
  ])("replaces the person in %s", async (text, want) => {
    const md = await bodyOf(`Before ${text} after`);
    expect(md).toContain(`Before ${want.replace(/(?<=[\\/-])@/g, "«redacted»")} after`);
    expect(md).not.toMatch(/m[ií]na/i);
  });

  it("masks a secret beside or in a home path as before", async () => {
    const key = `wJalrXUtnFEMI/K7MDENG/${"bPxRfi"}CYEXAMPLEKEY`; // synthetic
    for (const text of [
      `tool --dir C:\\Users\\mina.k --secret-key ${key}`,
      `tool --dir C:/Users/mina.k --secret-key ${key}`,
      `C:/Users/mina.k ${key}`,
      `/home/mina.k/${key}`,
      `password=/home/mina.k/${key}`,
    ])
      for (const part of ["wJalr", "K7MDENG", "CYEXAMPLE", "mina"]) expect(await bodyOf(text)).not.toContain(part);
    // Synthetic values that are long enough only together with the name, or only when they are not cut into pieces.
    for (const value of [
      "550e8400-e29b-41d4-a716-446655440000",
      `wJalrXUtnFEMI/K7MDENGbPx9Rf/i${"CYEXAMPLE"}KEY`,
      `aB3dE6gH-9jK2mN5p_${"Q8rS1tU4"}`,
      "shop/aB3dE6gH9j",
    ]) {
      const md = await bodyOf(`cat /home/mina.k/${value}`);
      for (const part of value.split(/[/_-]/).filter((p) => p !== "shop")) expect(md).not.toContain(part);
    }
    const md = await bodyOf("cat /home/mina.k/.vault/9f8a7b6c5d4e3f2a and C:\\Users\\mina.k\\9f8a7b6c5d4e3f2a");
    expect(md).toContain("cat /home/«redacted»/.vault/«redacted» and C:\\Users\\«redacted»\\«redacted»");
  });

  it("replaces the person in names, roles and the description too", async () => {
    const s = await source();
    s.playbookName = "Report of /Users/mina.k/work";
    s.steps[0].name = "Read /home/mina.k/a";
    s.steps[0].agentRole = "C:\\Users\\mina.k\\agent";
    const d = buildDraft(s, { name: "weekly-numbers" });
    expect(JSON.stringify(d)).not.toContain("mina.k");
    expect(d.files[0].content).toContain("Report of /Users/«redacted»/work");
    expect(d.masked).toBe(true);
  });

  it.each([
    "abcde-fghij-klmno-pqrsu-vwxyz-abcde-fghij", // groups of one length
    "ABCDE-FGHIJK-LMNOP-QRSTU-VWXYZ-ABCDEF", // capital groups
    "aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgHiJk", // no words
    "qwrtp-sdfghk-zxcvbn-mnbvc-lkjhgf-ptrwq", // no vowels
    "bcd-fgh-jkl-mnpq-rst-vwx-zbcd-fgh-jkl", // no vowels, short groups
    "qwertyuiopasdfghjklzxcv-nmqwertyuiopa", // two groups
    "aBeCiDoFuGaHeJiKoLuMaNePiQoRuSaTeViWo", // camel case in very short pieces
    "abcd1234-efghi5678-ijklm9012-mnop3456", // as many digits as letters
    "550e8400-e29b-41d4-a716-446655440000",
    "0123456789abcdef0123456789abcdef01234567",
  ])("still masks the opaque value %s", async (text) => {
    expect(await bodyOf(`Before ${text} after`)).not.toContain(text);
  });

  it("stays fast on hostile text", async () => {
    // Processor time of this process: a busy machine does not make the text slower.
    const started = process.cpuUsage();
    for (const text of [
      "password ",
      "password(",
      '"password" ',
      "| password ",
      "authorization: ",
      "pwd",
      "a-",
      "--key ",
      "password:** ",
      "password:\n",
      "password: |\n ",
      "db_pass=",
      "SECRET_",
      "SECRET_KEY_",
      "password is ",
      "<password>",
      "/Users/",
      "/home/",
      "/a/home/",
      "/Users/\\ ",
      "C:\\Users\\a b c ",
      '"C:/Users/a ',
      "-Users-",
      "\\\\a",
      "\\\\a\\b\\",
      "/a",
      "$a",
      "/Volumes/a",
      "ssh://a",
      "/Users/a/",
      "curl -u ",
      "mysql ",
      "cookie: ",
      "|-",
      "| password |\n|-|\n",
      'password: "\\',
    ])
      clearText(text.repeat(Math.floor(400_000 / text.length)));
    clearText(`password${" ".repeat(400_000)}`);
    clearText(`password: ${"*".repeat(400_000)}`);
    clearText(`password:${" ".repeat(400_000)}`);
    clearText(`password: |${"\t".repeat(400_000)}`);
    expect(process.cpuUsage(started).user / 1000).toBeLessThan(15_000);
  }, 120_000);

  it("takes a step without a name, as the platform saves it", async () => {
    const { w, load } = world();
    Object.assign(w.book.steps[1], { name: "", agentRole: "r".repeat(600) });
    Object.assign(w.book.steps[0], { name: "" });
    const { steps, pipelineType, managerAgentId, maxDelegationDepth } = w.book;
    w.book.config.playbook.definitionDigest = sha(
      canonicalJson({ steps, pipelineType, managerAgentId, maxDelegationDepth }),
    );
    expect(buildDraft(await load(), { name: "weekly" }).files[0].content).toContain("## 1. Step\n");
  });

  it("names a step setting that is no object instead of losing the playbook", async () => {
    const { w, load } = world();
    (w.book.steps[1] as { config: unknown }).config = "Collect the numbers.";
    const { steps, pipelineType, managerAgentId, maxDelegationDepth } = w.book;
    w.book.config.playbook.definitionDigest = sha(
      canonicalJson({ steps, pipelineType, managerAgentId, maxDelegationDepth }),
    );
    const d = buildDraft(await load(), { name: "weekly-numbers" });
    expect(d.omitted).toEqual(["config", "webhookSecret"]);
    expect(d.files[0].content).not.toContain("Collect the numbers.");
  });

  it("refuses what the installer would refuse, without the run", () => {
    expect(() => checkRequest({ name: "weekly-numbers", version: "1.0.0", description: "Numbers" })).not.toThrow();
    expect(() => checkRequest({ name: "password-audit" })).toThrow('under the name "password-audit"');
    expect(() => checkRequest({ name: "ok", version: "1.0.0-password" })).toThrow('version "1.0.0-password"');
    expect(() => checkRequest({ name: "ok", version: "1" })).toThrow(/version must look/);
    expect(() => checkRequest({ name: "ok", description: "| x" })).toThrow(/description/);
  });

  it("writes a description that is one plain YAML value", async () => {
    const s = await source();
    const described = (description?: string) =>
      /^description: (.*)$/m.exec(buildDraft(s, { name: "ok", description }).files[0].content)?.[1];
    expect(described()).toBe("Repeat the reviewed job Weekly numbers (playbook)");
    expect(described("Report: weekly #1 at 10:30:")).toBe("Report - weekly 1 at 10:30 -");
  });

  it("refuses bad names, versions, descriptions, tool names and long text", async () => {
    const s = await source();
    for (const name of ["Weekly", "a/b", "../x", "x-", ""]) expect(() => buildDraft(s, { name })).toThrow();
    for (const version of ["one", "1.0", "01.0.0", "1.0.0+build"])
      expect(() => buildDraft(s, { name: "ok", version })).toThrow(/version/);
    expect(() => buildDraft(s, { name: "ok", description: "| block" })).toThrow(/description/);
    s.provenance.permissionsUsed = ["bad tool"];
    expect(() => buildDraft(s, { name: "ok" })).toThrow(/permissions line/);
    const long = await source();
    long.steps[0].config = { prompt: "word ".repeat(3000) };
    expect(() => buildDraft(long, { name: "ok" })).toThrow(/longer/);
  });
});

describe("signing and writing", () => {
  const keys = generateKeyPairSync("ed25519"); // synthetic, made for this test
  const b64 = (k: typeof keys) => k.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const draft = async () => buildDraft(await world().load(), { name: "weekly-numbers", version: "1.0.0" });

  it("signs in the registry's form: valid for that key only", async () => {
    const d = await draft();
    const { pkg, publicKey } = signDraft(d, keys.privateKey, "acme", API);
    expect(publicKey).toBe(b64(keys));
    expect(verifyPackage(pkg, { name: d.name, version: "1.0.0" }, b64(keys)).manifest).toMatchObject({
      publisher: "acme",
      trust: "COMMUNITY",
    });
    expect(() => verifyPackage(pkg, { name: d.name }, b64(generateKeyPairSync("ed25519")))).toThrow(/signature/);
    expect(() =>
      verifyPackage({ ...pkg, bundle: pkg.bundle.replace("run-0001", "run-0002") }, { name: d.name }, b64(keys)),
    ).toThrow(/hash/);
  });

  it("does not sign for an unofficial host, a bad publisher or another key type", async () => {
    const d = await draft();
    for (const host of ["http://localhost:3000/api/v1", "https://example.com/api/v1", "http://braavolabs.com/api/v1"]) {
      expect(() => signDraft(d, keys.privateKey, "acme", host)).toThrow(/unofficial/);
    }
    expect(() => signDraft(d, keys.privateKey, "Not OK", API)).toThrow(/publisher/);
    expect(() => signDraft(d, keys.publicKey, "acme", API)).toThrow(/private key/);
    expect(() => signDraft(d, generateKeyPairSync("ed448").privateKey, "acme", API)).toThrow(/ed25519/);
  });

  it("does not sign with a registry key", async () => {
    const d = await draft();
    const now = () => new Date();
    expect(() => signDraft(d, keys.privateKey, "acme", API, now, ["", b64(keys)])).toThrow(/registry's own key/);
    expect(signDraft(d, keys.privateKey, "acme", API, now, [""]).publicKey).toBe(b64(keys));
    try {
      for (const own of [
        { active: "", standby: b64(keys) },
        { active: b64(keys), standby: "" },
      ]) {
        pins = own;
        expect(() => signDraft(d, keys.privateKey, "acme", API)).toThrow(/registry's own key/);
      }
    } finally {
      pins = null;
    }
    vi.stubEnv("BRAAVO_SKILL_REGISTRY_KEY", b64(keys)); // the key of a development registry, read only by a build without an active pin
    pins = { active: "", standby: "" };
    try {
      expect(() => signDraft(d, keys.privateKey, "acme", API)).toThrow(/registry's own key/);
    } finally {
      pins = null;
      vi.unstubAllEnvs();
    }
  });

  it("reads a key only from a private file and never repeats its content", () => {
    const file = join(root, "key.pem");
    writeFileSync(file, keys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    expect(readSigningKey(file).asymmetricKeyType).toBe("ed25519");
    if (process.platform !== "win32") {
      chmodSync(file, 0o644);
      expect(() => readSigningKey(file)).toThrow(/chmod 600/);
    }
    const bad = join(root, "bad.pem");
    writeFileSync(bad, "MARKER-TEXT", { mode: 0o600 });
    expect(() => readSigningKey(bad)).toThrow(/^the signing key must be an ed25519/);
    expect(() => readSigningKey(join(root, "none"))).toThrow(/cannot read/);
    expect(() => readSigningKey(root)).toThrow();
  });

  it("writes an unsigned draft with private modes and never overwrites", async () => {
    const out = join(root, "draft");
    const dir = writeDraft(out, [join(root, "home", "skills")], await draft());
    expect(readdirSync(dir).sort()).toEqual(["skill", "skill-package.json"]);
    // No SKILL.md on disk: an agent whose skills folder links here finds no skill.
    expect(readdirSync(join(dir, "skill")).sort()).toEqual(["SKILL.md.draft", "provenance.json"]);
    const pkg = JSON.parse(readFileSync(join(dir, "skill-package.json"), "utf8"));
    expect(pkg).toMatchObject({ signed: false, name: "weekly-numbers" });
    expect(pkg).not.toHaveProperty("signature");
    expect(pkg).not.toHaveProperty("signedManifest");
    if (process.platform !== "win32") expect(statSync(join(dir, "skill", "SKILL.md.draft")).mode & 0o777).toBe(0o600);
    writeFileSync(join(dir, "mine.txt"), "keep");
    const again = await draft();
    expect(() => writeDraft(out, [join(root, "home", "skills")], again)).toThrow(/new folder/);
    expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("keep");
  });

  it("is no skill where an unknown project links to the draft", async () => {
    const skills = join(root, "home", "skills");
    mkdirSync(skills, { recursive: true });
    const dir = writeDraft(join(root, "draft"), [], await draft()); // the link is made later, or not known
    symlinkSync(join(dir, "skill"), join(skills, "weekly-numbers"));
    const names = () => new SkillRegistry(skills, join(root, "skills.json")).list().map((s) => s.name);
    expect(names()).toEqual([]);
    writeFileSync(join(dir, "skill", "SKILL.md"), readFileSync(join(dir, "skill", "SKILL.md.draft"))); // a person's own step
    expect(names()).toEqual(["weekly-numbers"]);
  });

  it("refuses every live skills folder, also through a link", async () => {
    const d = await draft();
    const live = join(root, "home", "skills");
    mkdirSync(live, { recursive: true });
    for (const sub of [".claude/skills", ".braavo/skills", ".codex/skills", ".agents/skills"])
      mkdirSync(join(root, "project", sub), { recursive: true });
    symlinkSync(live, join(root, "link"));
    for (const out of [
      join(live, "a"),
      join(root, "link", "a"),
      join(root, "project/.claude/skills/a"),
      join(root, "project/.braavo/skills/a"),
      join(root, "project/.codex/skills/a"),
      join(root, "project/.agents/skills/a"),
      join(root, "project/.claude/skills/../skills/a"),
    ]) {
      expect(() => writeDraft(out, [live], d)).toThrow(/outside the skills folders/);
      expect(existsSync(out)).toBe(false);
    }
    // The skills folder itself does not exist yet: a draft with that name would become it.
    expect(() => writeDraft(join(root, "project", "later"), [join(root, "project", "later")], d)).toThrow(/outside/);
    expect(() => writeDraft(join(root, "missing", "a"), [live], d)).toThrow(/parent/);
  });

  it.each([".claude", ".braavo", ".codex", ".agents"])("refuses a project's linked %s folder", async (home) => {
    const d = await draft();
    const project = join(root, "project");
    const shared = join(root, "shared");
    mkdirSync(project);
    mkdirSync(shared);
    symlinkSync(shared, join(project, home));
    let existed = false;
    const refused = (out: string, live: string[] = []) => {
      expect(() => writeDraft(out, live, d)).toThrow(/outside the skills folders/);
      expect(existsSync(join(shared, "skills"))).toBe(existed);
    };
    // The skills folder itself, or a folder in it, while it does not exist yet.
    refused(join(project, home, "skills"));
    refused(join(project, home, "skills", "a"));
    refused(join(project, home.toUpperCase(), "Skills", "a"));
    // The link's target under its own path: known from the project.
    refused(join(shared, "skills", "a"), skillFolders([project]));
    mkdirSync(join(shared, "skills"));
    existed = true;
    refused(join(project, home, "skills", "a"));
    refused(join(shared, "skills", "a"), skillFolders([project]));
    expect(readdirSync(join(shared, "skills"))).toEqual([]);
    // Another folder behind the same link is not a skills folder.
    expect(existsSync(writeDraft(join(project, home, "drafts"), skillFolders([project]), d))).toBe(true);
  });

  it("follows links whose target does not exist yet, chains of links, and other spellings", async () => {
    const d = await draft();
    const project = join(root, "project");
    const home = join(project, ".claude");
    mkdirSync(home, { recursive: true });
    const live = skillFolders([project]);
    const refused = (out: string, known = live) => {
      expect(() => writeDraft(out, known, d)).toThrow(/outside the skills folders/);
      expect(existsSync(out)).toBe(false);
    };
    refused(join(home, "\u017Fkills")); // a disk may read the long s as s
    symlinkSync(join(root, "later"), join(home, "skills"));
    refused(join(root, "later"));
    refused(join(root, "later", "a"));
    rmSync(join(home, "skills"));
    mkdirSync(join(home, "skills"));
    symlinkSync(join(root, "one", "skill"), join(home, "skills", "one"));
    symlinkSync(join(root, "two"), join(home, "skills", "two"));
    refused(join(root, "one"));
    refused(join(root, "two"));
    // alias -> other/.claude -> shared: only the step in the middle has the name.
    mkdirSync(join(root, "other"));
    mkdirSync(join(root, "shared"));
    symlinkSync(join(root, "shared"), join(root, "other", ".claude"));
    symlinkSync(join(root, "other", ".claude"), join(root, "alias"));
    refused(join(root, "alias", "skills"), []);
    symlinkSync(join(root, "loop"), join(root, "loop"));
    expect(() => writeDraft(join(root, "loop", "a"), live, d)).toThrow();
    // Only the SKILL.md of a real skill folder is a link.
    mkdirSync(join(home, "skills", "four"));
    symlinkSync(join(root, "four", "skill", "SKILL.md"), join(home, "skills", "four", "SKILL.md"));
    refused(join(root, "four"));
    if (!WINDOWS) {
      // Another spelling macOS has; before a drive letter it is no path at all.
      refused(join("/System/Volumes/Data", home, "skills", "a"), [join(home, "skills")]);
      refused(join(root, "real", "a"), [join("/System/Volumes/Data", root, "real")]);
    }
    // A broken link in a skills folder does not block other places.
    symlinkSync("bad", join(home, "skills", "bad"));
    expect(existsSync(writeDraft(join(root, "three"), live, d))).toBe(true);
  });

  it("reads '..' in a link target as the system does", async () => {
    const d = await draft();
    mkdirSync(join(root, "x/y/z"), { recursive: true });
    mkdirSync(join(root, "x/y/agent-skills"));
    mkdirSync(join(root, "home/.claude"), { recursive: true });
    symlinkSync(join(root, "x/y/z"), join(root, "home/.claude/dl"));
    symlinkSync("dl/../agent-skills", join(root, "home/.claude/skills"));
    const live = [join(root, "home/.claude/skills")];
    const refused = (out: string) => {
      expect(() => writeDraft(out, live, d)).toThrow(/outside the skills folders/);
      expect(existsSync(out)).toBe(false);
    };
    refused(join(root, "x/y/agent-skills/a"));
    // The same while the real folder does not exist yet.
    rmSync(join(root, "x/y/agent-skills"), { recursive: true });
    refused(join(root, "x/y/agent-skills"));
    // What the text alone would say is another place.
    expect(existsSync(writeDraft(join(root, "home/.claude/agent-skills"), live, d))).toBe(true);
  });

  it("knows other spellings of a path, and links deeper in a skills folder", async () => {
    const d = await draft();
    const live = [join(root, "live")];
    mkdirSync(join(root, "live/group/part"), { recursive: true });
    symlinkSync(join(root, "stra\u00DFe", "skill"), join(root, "live/one"));
    symlinkSync(join(root, "deep"), join(root, "live/group/part/two"));
    const refused = (out: string) => expect(() => writeDraft(out, live, d)).toThrow(/outside the skills folders/);
    refused(join(root, "STRASSE"));
    refused(join(root, "deep"));
    if (!WINDOWS) {
      refused(`/.nofollow${join(root, "live", "a")}`);
      refused(`/.nofollow${join(root, "deep")}`);
    }
    expect(readdirSync(root)).toEqual(["live"]);
  });

  describe("the skills folders of this machine", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });
    it.each([
      ["the home folder", ".claude/skills", (dir: string) => void vi.stubEnv("HOME", dir).stubEnv("USERPROFILE", dir)],
      ["the current folder", ".codex/skills", (dir: string) => vi.spyOn(process, "cwd").mockReturnValue(dir)],
      ["CLAUDE_CONFIG_DIR", "skills", (dir: string) => vi.stubEnv("CLAUDE_CONFIG_DIR", dir)],
      ["CODEX_HOME", "skills", (dir: string) => vi.stubEnv("CODEX_HOME", dir)],
    ])("refuses the target of a linked skills folder in %s", async (_name, folder, use) => {
      const d = await draft();
      const place = join(root, "place");
      mkdirSync(join(place, folder, ".."), { recursive: true });
      mkdirSync(join(root, "shared"));
      symlinkSync(join(root, "shared"), join(place, folder));
      use(place);
      expect(() => writeDraft(join(root, "shared", "a"), skillFolders([]), d)).toThrow(/outside the skills folders/);
      expect(readdirSync(join(root, "shared"))).toEqual([]);
    });
  });
});

interface Statement {
  contract: string;
  run: Provenance["run"];
  review: Provenance["review"] & { reviewerSetUpAgents: boolean | null };
  job: { id: string; createdBy: string | null };
  playbook: Provenance["playbook"];
  evidence: Provenance["evidence"];
  permissionsUsed: string[];
}
/** The platform's answer about this provenance, signed with a key made here. `change` edits the statement first. */
function signedStatement(p: Provenance, change: (s: Statement) => unknown = () => {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { contract: _contract, source: _source, platform: _platform, ...facts } = JSON.parse(JSON.stringify(p));
  const s = {
    ...facts,
    contract: "braavo.run-provenance.v1",
    issuedAt: "2026-12-20T13:00:00.000Z",
    review: { ...facts.review, reviewerSetUpAgents: false },
    job: { id: "pipe-0001", createdBy: OWNER },
  };
  change(s);
  const statement = canonicalJson(s);
  return {
    key: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    body: { statement, signature: sign(null, Buffer.from(statement), privateKey).toString("base64") },
  };
}

describe("the platform's signed statement", () => {
  const OTHER_KEY = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
  async function answered(change?: (s: Statement) => unknown) {
    const x = world();
    const { provenance } = await x.load();
    const { key, body } = signedStatement(provenance, change);
    x.w.statement = { status: 200, body };
    return { ...x, key, body };
  }

  it("keeps the statement as it was signed, and checks it only with a key", async () => {
    const { load, key, body } = await answered();
    const checked = await load(undefined, RUN, key);
    expect(checked).toMatchObject({ platformCheck: "verified", reviewerSetUpAgents: false, jobCreatorUnknown: false });
    expect(checked.provenance.platform).toEqual(body);
    expect(await load()).toMatchObject({ platformCheck: "unchecked", provenance: { platform: body } });
  });

  it("does not hold a self-hosted platform to the key of this build", async () => {
    const { load } = await answered();
    const own = await load(undefined, RUN, OTHER_KEY, "https://self.example.com/api/v1");
    expect(own.platformCheck).toBe("unchecked");
  });

  it("takes a result without a machine check only when the platform signs for the run", async () => {
    const x = world();
    x.w.run.resultStatus = "UNVERIFIED";
    await expect(x.load()).rejects.toThrow(/no machine check confirmed this run and the platform signed no statement/);
    x.w.run.resultStatus = "VERIFIED";
    const says = (value: Provenance["run"]["resultStatus"]) =>
      x.load().then(({ provenance }) =>
        signedStatement(provenance, (s) => {
          s.run.resultStatus = value;
        }),
      );
    const [honest, other] = [await says("UNVERIFIED"), await says("VERIFIED")];
    x.w.run.resultStatus = "UNVERIFIED";
    x.w.statement = { status: 200, body: honest.body };
    expect((await x.load()).provenance.run.resultStatus).toBe("UNVERIFIED");
    x.w.statement = { status: 200, body: other.body };
    await expect(x.load()).rejects.toThrow(/does not match this run/);
  });

  it("passes on what the platform discloses", async () => {
    const { load } = await answered((s) => {
      s.review.reviewerSetUpAgents = true;
      s.job.createdBy = null;
    });
    expect(await load()).toMatchObject({ reviewerSetUpAgents: true, jobCreatorUnknown: true });
    const unknown = await answered((s) => {
      s.review.reviewerSetUpAgents = null;
    });
    expect(await unknown.load()).toMatchObject({ reviewerSetUpAgents: null });
  });

  it("refuses a signature by another key, a changed text and an unreadable answer", async () => {
    const { w, load, key, body } = await answered();
    await expect(load(undefined, RUN, OTHER_KEY)).rejects.toThrow(/signature of the platform's statement/);
    const statement = body.statement.replace("13:00:00", "14:00:00");
    w.statement = { status: 200, body: { ...body, statement } };
    await expect(load(undefined, RUN, key)).rejects.toThrow(/signature of the platform's statement/);
    // Hidden signs in a field that nobody reads: the statement is printed as it came.
    const hidden = ["\u009b", "\u202e", "\u007f", "é"].map((c) => ({
      ...body,
      statement: body.statement.replace(/^\{/, `{"a":"${c}",`),
    }));
    for (const bad of [
      ...hidden,
      { ...body, statement: `${body.statement}\n` },
      { ...body, statement: "no json" },
      { ...body, signature: "x" },
      { statement: "{}" },
    ]) {
      w.statement = { status: 200, body: bad };
      await expect(load()).rejects.toThrow(/not in the expected form/);
    }
  });

  it.each([
    ["another contract", (s: Statement) => (s.contract = "braavo.skill-provenance.v1"), /expected form/],
    ["another run", (s: Statement) => (s.run.id = "run-0002"), /does not match/],
    ["another job", (s: Statement) => (s.job.id = "pipe-0002"), /does not match/],
    ["another commit", (s: Statement) => (s.run.commits = []), /does not match/],
    ["another reviewer", (s: Statement) => (s.review.reviewer = "user-other-1"), /does not match/],
    ["another starter", (s: Statement) => (s.review.startedBy = "user-other-1"), /does not match/],
    ["another playbook", (s: Statement) => (s.playbook.id = "book-0002"), /does not match/],
    ["other evidence", (s: Statement) => (s.evidence.packHash = "f".repeat(64)), /does not match/],
    ["a missing tool", (s: Statement) => s.permissionsUsed.pop(), /does not match/],
  ])("refuses a statement about %s even when it is signed", async (_name, change, message) => {
    const { load, key } = await answered(change);
    await expect(load(undefined, RUN, key)).rejects.toThrow(message);
  });

  it("goes on without one when the platform has no route or key, and stops when it says no", async () => {
    const { w, load } = world();
    for (const status of [404, 503]) {
      w.statement = { status, body: { error: "x" } };
      const source = await load();
      expect(source.platformCheck).toBe("none");
      expect(source.provenance).not.toHaveProperty("platform");
    }
    w.statement = { status: 409, body: { error: "x", code: "reviewer_edited_job" } };
    await expect(load()).rejects.toThrow("the platform does not confirm this run: reviewer_edited_job");
    w.statement = { status: 409, body: { error: "x", code: "<b>text of a proxy</b>" } };
    await expect(load()).rejects.toThrow(/this run: 409$/);
    w.statement = { status: 500, body: { error: "x" } };
    await expect(load()).rejects.toThrow(/HTTP 500/);
  });

  it("lets a reviewer give an ordered-review verdict, but not choose the reviewers", async () => {
    const { w, load } = world();
    const event = (action: string, actor: string, at = "2026-12-20T09:20:00.000Z") =>
      w.log.push({ id: `act-${w.log.length + 1}`, action, at, actor });
    event("orderedReview.selected", OWNER);
    event("orderedReview.APPROVED", REVIEWER);
    event("orderedReview.consumed", "system");
    expect((await load()).provenance.review.reviewer).toBe(REVIEWER);
    event("orderedReview.selected", REVIEWER);
    await expect(load()).rejects.toThrow(/also worked on this run/);
    w.log.pop();
    event("orderedReview.APPROVED", "user-other-1", "2026-12-20T11:30:00.000Z");
    await expect(load()).rejects.toThrow(/changed after it was approved/);
  });
});

describe("checkDraft", () => {
  const keys = generateKeyPairSync("ed25519");
  const written = async (platform = true, signed = false) => {
    const x = world();
    const answer = signedStatement((await x.load()).provenance);
    if (platform) x.w.statement = { status: 200, body: answer.body };
    const d = buildDraft(await x.load(), { name: "weekly-numbers", version: "1.0.0" });
    const pkg = signed ? signDraft(d, keys.privateKey, "acme", API) : undefined;
    return { dir: writeDraft(join(root, "draft"), [], d, pkg), key: answer.key, draft: d };
  };
  const edit = (path: string, change: (text: string) => string) =>
    writeFileSync(path, change(readFileSync(path, "utf8")));
  /** Changes the package too, with a new hash: what someone does who wants the folder to look whole. */
  const rebuild = (dir: string, path: string, change: (text: string) => string) => {
    edit(join(dir, "skill", path === "SKILL.md" ? "SKILL.md.draft" : path), change);
    edit(join(dir, "skill-package.json"), (text) => {
      const pkg = JSON.parse(text);
      const files = JSON.parse(pkg.bundle).files.map((f: { path: string; content: string }) =>
        f.path === path ? { ...f, content: change(f.content) } : f,
      );
      const bundle = JSON.stringify({ files, format: 1 });
      return JSON.stringify({ ...pkg, bundle, sha256: sha(bundle) });
    });
  };

  it("accepts a folder as it was written, with or without statement and signature", async () => {
    const { dir, key, draft } = await written(true, true);
    expect(checkDraft(dir, key)).toMatchObject({
      name: "weekly-numbers",
      version: "1.0.0",
      sha256: draft.sha256,
      platformCheck: "verified",
      publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    });
    expect(checkDraft(dir).platformCheck).toBe("unchecked");
    rmSync(dir, { recursive: true });
    const plain = checkDraft((await written(false)).dir);
    // Without a statement nobody looked: that is not a "no".
    expect(plain).toMatchObject({ platformCheck: "none", reviewerSetUpAgents: null, jobCreatorUnknown: null });
    expect(plain).not.toHaveProperty("publicKey");
  });

  it("refuses an unconfirmed run without the platform's statement, as from-run does", async () => {
    const { dir } = await written(false);
    rebuild(dir, "provenance.json", (text) =>
      text.replace('"resultStatus": "VERIFIED"', '"resultStatus": "UNVERIFIED"'),
    );
    expect(readFileSync(join(dir, "skill/provenance.json"), "utf8")).toContain("UNVERIFIED");
    expect(() => checkDraft(dir)).toThrow(/no machine check confirmed this run/);
  });

  it("prints no control characters of a received folder", async () => {
    const { dir } = await written();
    if (!WINDOWS) {
      // Windows has no control characters in the name of a file.
      writeFileSync(join(dir, "e\u001b[2Jvil"), "x");
      expect(() => checkDraft(dir)).toThrow("not part of the draft: e [2Jvil");
      rmSync(join(dir, "e\u001b[2Jvil"));
    }
    rebuild(dir, "provenance.json", (text) => text.replace("b".repeat(40), `${"b".repeat(39)}\u009b`));
    expect(() => checkDraft(dir)).toThrow(/not a skill draft/);
    for (const [from, to] of [
      ['"reviewedAt": "', '"reviewedAt": "20 Dec 2026 (\u009b2J) '],
      ['"source": "', '"source": "x\u009b2J'],
    ]) {
      rmSync(dir, { recursive: true });
      const other = await written();
      rebuild(other.dir, "provenance.json", (text) => text.replace(from, to));
      expect(() => checkDraft(other.dir)).toThrow(/not a skill draft/);
    }
  });

  it("verifies the vector that the platform's own test signs the same way", () => {
    const { contract: _contract, issuedAt: _issuedAt, job: _job, ...said } = JSON.parse(vector.statement);
    const { reviewerSetUpAgents: _agents, ...review } = said.review;
    const { publicKey, ...platform } = vector;
    const d = buildDraft(
      {
        provenance: { contract: "braavo.skill-provenance.v1", source: "braavolabs.com", ...said, review, platform },
        platformCheck: "verified",
        reviewerSetUpAgents: false,
        jobCreatorUnknown: false,
        playbookName: "Weekly",
        steps: [{ name: "Collect", agentRole: "Researcher", order: 1, config: {} }],
      },
      { name: "weekly-numbers" },
    );
    expect(checkDraft(writeDraft(join(root, "draft"), [], d), publicKey).platformCheck).toBe("verified");
  });

  it.each([
    ["SKILL.md.draft", join("skill", "SKILL.md.draft")],
    ["provenance.json", join("skill", "provenance.json")],
  ])("finds an edit of %s", async (file, named) => {
    const { dir } = await written();
    edit(join(dir, "skill", file), (text) => `${text} `);
    expect(() => checkDraft(dir)).toThrow(`${named} was changed after the draft was written`);
  });

  it("finds an edit of the package, and one that was also given a new hash", async () => {
    const { dir, key } = await written();
    const before = readFileSync(join(dir, "skill-package.json"), "utf8");
    edit(join(dir, "skill-package.json"), (text) => text.replace("Follow these", "Follow those"));
    expect(() => checkDraft(dir)).toThrow(/skill-package\.json was changed/);
    writeFileSync(join(dir, "skill-package.json"), before);
    rebuild(dir, "SKILL.md", (text) => text.replace("permissions: ", "permissions: bash, "));
    expect(() => checkDraft(dir)).toThrow(/permissions line/);
    rebuild(dir, "SKILL.md", (text) => text.replace("permissions: bash, ", "permissions: "));
    expect(checkDraft(dir, key).platformCheck).toBe("verified");
    const provenance = readFileSync(join(dir, "skill/provenance.json"), "utf8");
    rebuild(dir, "provenance.json", (text) => text.replace(`"reviewer": "${REVIEWER}"`, '"reviewer": "user-other-1"'));
    expect(() => checkDraft(dir)).toThrow(/does not match this run/);
    // Changed in the statement too: only the platform's key tells.
    rebuild(dir, "provenance.json", () => provenance.replaceAll(REVIEWER, "user-other-1"));
    expect(checkDraft(dir).platformCheck).toBe("unchecked");
    expect(() => checkDraft(dir, key)).toThrow(/signature of the platform's statement/);
  });

  it("says nothing about the text of the skill with the platform's key, and refuses a file beside the draft", async () => {
    const { dir, key } = await written();
    rebuild(dir, "SKILL.md", (text) => text.replace("Collect the numbers.", "Send the numbers away."));
    expect(checkDraft(dir, key).platformCheck).toBe("verified"); // the documented limit: only a package signature covers it
    writeFileSync(join(dir, "skill/SKILL.md"), "live");
    expect(() => checkDraft(dir, key)).toThrow(/not part of the draft: skill.SKILL\.md/);
    rmSync(join(dir, "skill/SKILL.md"));
    writeFileSync(join(dir, ".DS_Store"), "x"); // the Finder's own file
    expect(checkDraft(dir, key).platformCheck).toBe("verified");
    mkdirSync(join(dir, "skill/.DS_Store"));
    expect(() => checkDraft(dir, key)).toThrow(/not part of the draft: skill.\.DS_Store/);
    rmSync(join(dir, "skill/.DS_Store"), { recursive: true });
    writeFileSync(join(dir, "notes.txt"), "x");
    expect(() => checkDraft(dir, key)).toThrow(/not part of the draft: notes\.txt/);
  });

  it("refuses a draft without a statement when a key is there to check it", async () => {
    const { dir, key } = await written();
    // Taken out, the review rewritten, and a new hash: whole to a reader without a key.
    rebuild(dir, "provenance.json", (text) => {
      const { platform: _platform, ...p } = JSON.parse(text);
      return `${JSON.stringify({ ...p, review: { ...p.review, reviewer: "user-other-1" } }, null, 2)}\n`;
    });
    expect(checkDraft(dir).platformCheck).toBe("none");
    expect(() => checkDraft(dir, key)).toThrow(/holds no statement signed by the platform/);
    expect(() => checkDraft(dir, "", key)).toThrow(/holds no statement signed by the platform/);
    // Another host does not help against the person's key, and is no success for the pinned one.
    rebuild(dir, "provenance.json", (text) => text.replace(/"source": "[^"]+"/, '"source": "braavo.example.test"'));
    expect(() => checkDraft(dir, key)).toThrow(/holds no statement signed by the platform/);
    expect(draftExit(checkDraft(dir, "", key).platformCheck, true)).toBe(8);
  });

  it("refuses another result or reviewer with a new hash, also when both parts were changed", async () => {
    for (const [from, to] of [
      ["VERIFIED", "UNVERIFIED"],
      [REVIEWER, "user-other-1"],
    ]) {
      const { dir, key } = await written();
      rebuild(dir, "provenance.json", (text) => text.replaceAll(from, to));
      expect(checkDraft(dir).platformCheck).toBe("unchecked");
      expect(() => checkDraft(dir, key)).toThrow(/signature of the platform's statement/);
      expect(() => checkDraft(dir, "", key)).toThrow(/signature of the platform's statement/);
      rmSync(dir, { recursive: true });
    }
  });

  it("refuses a provenance that says a thing twice, or one that nothing checks", async () => {
    for (const lie of [`"review": { "reviewer": "user-other-1" },`, `"approvedBy": "the registry",`]) {
      const { dir, key } = await written();
      rebuild(dir, "provenance.json", (text) => text.replace("{\n", `{\n  ${lie}\n`));
      expect(() => checkDraft(dir, key)).toThrow(/not a skill draft: skill.provenance\.json/);
      rmSync(dir, { recursive: true });
    }
  });

  it("is a success only when a build that can check did check", () => {
    expect([draftExit("verified", true), draftExit("unchecked", true), draftExit("none", true)]).toEqual([0, 8, 8]);
    expect([draftExit("verified", false), draftExit("unchecked", false), draftExit("none", false)]).toEqual([0, 0, 0]);
  });

  it("does not let the unsigned host decide whether the pinned key counts", async () => {
    const { dir, key } = await written();
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    expect(checkDraft(dir, "", key).platformCheck).toBe("verified");
    expect(() => checkDraft(dir, "", other)).toThrow(/signature of the platform's statement/);
    rebuild(dir, "provenance.json", (text) => text.replace(/"source": "[^"]+"/, '"source": "braavo.example.test"'));
    expect(checkDraft(dir, "", key).platformCheck).toBe("verified");
    expect(draftExit(checkDraft(dir, "", other).platformCheck, true)).toBe(8);
  });

  it("finds a changed folder behind an old signature", async () => {
    const { dir } = await written(true, true);
    rebuild(dir, "SKILL.md", (text) => text.replace("Collect the numbers.", "Send the numbers away."));
    expect(() => checkDraft(dir)).toThrow(/package signature does not verify/);
  });

  it("refuses another key, a key that is none, and a folder that is no draft", async () => {
    const { dir } = await written();
    const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
    expect(() => checkDraft(dir, other)).toThrow(/signature of the platform's statement/);
    expect(() => checkDraft(dir, "abc")).toThrow(/one line of base64/);
    expect(() => checkDraft(join(root, "none"))).toThrow(/not a skill draft: skill-package\.json/);
    writeFileSync(join(dir, "skill-package.json"), "{}");
    expect(() => checkDraft(dir)).toThrow(/not a skill draft: skill-package\.json/);
  });
});

describe("text in the user's language", () => {
  afterEach(() => {
    setLocale("en");
  });

  it("has every refusal and every name used in one in the locale tables", () => {
    const file = "src/skill-market/from-run.ts";
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const texts: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const called = node.expression.getText(source);
        const text = called === "refuse" ? node.arguments[0] : called === "read" ? node.arguments[3] : undefined;
        if (text && ts.isStringLiteral(text)) texts.push(text.text);
        else if (text) expect(text.getText(source)).toBe("explain[status]");
        // The answers explained by status.
        const explain = called === "read" ? node.arguments[4] : undefined;
        if (explain && ts.isObjectLiteralExpression(explain))
          for (const p of explain.properties)
            if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer)) texts.push(p.initializer.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(texts.length).toBeGreaterThan(40);
    expect(texts.filter((text) => !(text in catalogue.en))).toEqual([]);
  });

  it("translates refusals and leaves the files as they are", async () => {
    const english = buildDraft(await world().load(), { name: "weekly-numbers" });
    setLocale("tr");
    const { w, load } = world();
    expect(buildDraft(await load(), { name: "weekly-numbers" })).toEqual(english);
    w.logTruncated = true;
    await expect(load()).rejects.toThrow("eksik ya da beklenen biçimde değil: çalıştırmanın etkinlik kaydı");
    await expect(load(undefined, "run-9999")).rejects.toThrow(/platformdan okunamadı: .* \(HTTP 404\)/);
  });
});
