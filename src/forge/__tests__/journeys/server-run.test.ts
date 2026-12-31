/** Journeys on a made-up platform: start a job and decide on it, stop it, and use an outside service. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT } from "../../exit-codes";
import { builtCli, until, world, type Route, type World } from "./harness";

let cli: ReturnType<typeof builtCli>;
let open: World | undefined;
beforeAll(() => { cli = builtCli(); }, 90_000);
afterAll(() => cli?.remove());
afterEach(async () => { await open?.close(); open = undefined; });

const HOOK = `wh_${"a".repeat(16)}_${"b".repeat(16)}`;

/** A platform with one pipeline: its run waits for a person before its one outside action. */
function platform() {
  const state = {
    runs: new Map<string, string>(), approvals: new Map<string, { runId: string; status: string }>(),
    actions: 0, latch: false, hook: null as string | null, fired: 0,
  };
  const route: Route = ({ method, path, body }) => {
    const [where] = path.replace("/api/v1", "").split("?");
    const is = (m: string, p: RegExp) => (method === m ? p.exec(where!) : null);
    let hit: RegExpExecArray | null;
    if (is("POST", /^\/auth\/login$/)) return { body: { token: "made-up-access", refreshToken: "made-up-refresh", user: { email: body.email } } };
    if (is("GET", /^\/users\/me$/)) return { body: { email: "person@example.invalid", role: "OWNER", tenant: { id: "t1", name: "Made Up" } } };
    if (is("POST", /^\/pipelines\/p1\/run$/)) {
      if (state.latch) return { status: 423, body: { error: "A stop is on." } };
      const id = `run_${state.runs.size + 1}`;
      state.runs.set(id, "WAITING_APPROVAL");
      state.approvals.set(`apr_${state.runs.size}`, { runId: id, status: "PENDING" });
      return { body: { id, status: "PENDING" } };
    }
    if ((hit = is("GET", /^\/runs\/(run_\d+)$/))) return { body: { id: hit[1], status: state.runs.get(hit[1]!) } };
    if ((hit = is("POST", /^\/runs\/(run_\d+)\/stop$/))) {
      state.runs.set(hit[1]!, "CANCELLED");
      for (const a of state.approvals.values()) if (a.runId === hit[1]) a.status = "REJECTED";
      return { body: { success: true, status: "CANCELLED" } };
    }
    if (is("GET", /^\/approvals$/)) {
      const wanted = new URLSearchParams(path.split("?")[1]).get("status") ?? "PENDING";
      return { body: { nextCursor: null, groups: [...state.approvals].filter(([, a]) => a.status === wanted)
        .map(([id, a]) => ({ runId: a.runId, approvals: [{ id, runId: a.runId, type: "SPEND", description: "Send the made-up order" }] })) } };
    }
    if ((hit = is("POST", /^\/approvals\/(apr_\d+)\/decide$/))) {
      const approval = state.approvals.get(hit[1]!)!;
      if (approval.status !== "PENDING") return { status: 409, body: { error: "already decided" } };
      approval.status = body.decision;
      if (body.decision === "APPROVED") state.actions++;
      state.runs.set(approval.runId, body.decision === "APPROVED" ? "COMPLETED" : "STOPPED");
      return { body: { success: true, decision: body.decision } };
    }
    if (is("POST", /^\/governance\/scope-stop$/)) {
      state.latch = true;
      const stopped = [...state.runs].filter(([, s]) => s === "WAITING_APPROVAL").map(([id]) => id);
      for (const id of stopped) state.runs.set(id, "CANCELLED");
      return { body: { scope: body.scope, latchId: "latch_1", stopped, ended: stopped, failed: [] } };
    }
    if (is("GET", /^\/governance\/scope-stop$/)) return { body: { latches: state.latch
      ? [{ id: "latch_1", scope: "tenant", targetId: "t1", engagedBy: "u1", engagedAt: "2026-01-01T00:00:00.000Z" }] : [] } };
    if (is("POST", /^\/governance\/scope-stop\/release$/)) { state.latch = false; return { body: { success: true, scope: body.scope, released: ["latch_1"] } }; }
    if (is("GET", /^\/external-connections$/)) return { body: [{ id: "conn_1", platform: "GENERIC", label: "Made-up service", status: "ACTIVE", enabled: true, baseUrl: "https://service.example.invalid" }] };
    if (is("PUT", /^\/external-connections\/conn_1\/webhook$/)) {
      state.hook = body.webhookUrl === null ? null : HOOK;
      return { body: { connectionId: "conn_1", targetId: state.hook } };
    }
    if (is("GET", /^\/external-connections\/conn_1\/workflows$/)) return { body: state.hook ? [{ id: state.hook, active: true }] : [] };
    if (is("POST", /^\/external-connections\/conn_1\/control$/)) { state.fired++; return { body: { ok: true } }; }
    return undefined;
  };
  return { state, route };
}

async function signedIn() {
  const server = platform();
  open = await world(server.route);
  const pc = cli.computer(open);
  expect((await pc.run(["login", "--email", "person@example.invalid", "--password", "made-up-password"])).status).toBe(EXIT.OK);
  const decisions = () => open!.calls.filter(c => c.path.endsWith("/decide"));
  return { ...server, pc, decisions };
}

describe("journey: run a job and approve what it asks (J13, J06)", () => {
  it("starts the job, reads the question, says yes, and the action happens once", async () => {
    const { pc, state, decisions } = await signedIn();
    const started = await pc.run(["run", "p1", "--yes"]);
    expect(started.stdout).toContain("run_1");
    const watching = pc.run(["watch", "run_1", "--json"]);
    const waiting = await pc.run(["approve", "--list"]);
    expect(waiting.stdout).toContain("apr_1");
    expect(waiting.stdout).toContain("Send the made-up order");

    expect((await pc.run(["approve", "apr_1"])).status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(state.actions).toBe(0);
    expect((await pc.run(["approve", "apr_1", "--yes"])).status).toBe(EXIT.OK);

    const ended = await watching;
    expect(ended.status).toBe(EXIT.OK);
    expect(JSON.parse(ended.stdout)).toMatchObject({ id: "run_1", status: "COMPLETED" });
    expect((await pc.run(["approve", "apr_1", "--yes"])).status).not.toBe(EXIT.OK);
    expect(state.actions).toBe(1);
    expect(decisions()).toHaveLength(1);
  }, 60_000);

  it("says no, and nothing happens (J07)", async () => {
    const { pc, state } = await signedIn();
    await pc.run(["run", "p1", "--yes"]);
    expect((await pc.run(["approve", "apr_1", "--deny", "--yes"])).status).toBe(EXIT.OK);
    const ended = await pc.run(["watch", "run_1"]);
    expect(ended.status).toBe(EXIT.GENERAL);
    expect((await pc.run(["approve", "--list"])).stdout).not.toContain("apr_1");
    expect(state.actions).toBe(0);
  }, 60_000);
});

describe("journey: stop a running job, stop everything (J09)", () => {
  it("stops one run, which then asks nothing and does nothing", async () => {
    const { pc, state } = await signedIn();
    await pc.run(["run", "p1", "--yes"]);
    const watching = pc.run(["watch", "run_1", "--json"]);
    await until(() => open!.calls.some(c => c.method === "GET" && c.path.endsWith("/runs/run_1")), "the watch to look");
    expect((await pc.run(["stop", "run_1", "--yes"])).status).toBe(EXIT.OK);
    expect(JSON.parse((await watching).stdout)).toMatchObject({ status: "CANCELLED" });
    expect((await pc.run(["approve", "apr_1", "--yes"])).status).not.toBe(EXIT.OK);
    expect(state.actions).toBe(0);
  }, 60_000);

  it("stops the whole team, refuses a new run, and starts again after the release", async () => {
    const { pc, state } = await signedIn();
    await pc.run(["run", "p1", "--yes"]);
    expect((await pc.run(["stop-all", "team", "--yes"])).status).toBe(EXIT.OK);
    expect(state.runs.get("run_1")).toBe("CANCELLED");
    expect((await pc.run(["stop-all"])).stdout).toContain("the whole team");
    expect((await pc.run(["run", "p1", "--yes"])).status).not.toBe(EXIT.OK);
    expect(state.runs.size).toBe(1);
    expect((await pc.run(["stop-all", "release", "team", "--yes"])).status).toBe(EXIT.OK);
    expect((await pc.run(["run", "p1", "--yes"])).stdout).toContain("run_2");
  }, 60_000);
});

describe("journey: connect an outside service and use it (J12)", () => {
  it("lists the connection, registers its hook and fires it", async () => {
    const { pc, state } = await signedIn();
    expect((await pc.run(["connections"])).stdout).toContain("Made-up service");
    const input = "https://service.example.invalid/hooks/made-up";
    expect((await pc.run(["connect", "webhook", "register", "conn_1"], { input })).status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect((await pc.run(["connect", "webhook", "register", "conn_1", "--yes"], { input })).status).toBe(EXIT.OK);
    expect((await pc.run(["connect", "webhook", "target", "conn_1"])).stdout).toContain(HOOK);
    expect((await pc.run(["connect", "webhook", "trigger", "conn_1", HOOK, "--yes"])).status).toBe(EXIT.OK);
    expect(state.fired).toBe(1);
  }, 60_000);
});
