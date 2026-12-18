import { expect, it } from "vitest";
import { DaemonStore } from "../store";
import { ApprovalCenter } from "../workers";
import { RelayApprovals } from "../relay-approval";
import { RelayBridge } from "../../forge/relay-bridge";
import { createRelayTransport } from "../../forge/relay-transport";

it.each([
  { command: ["rm", "-rf", "/private/toy/.env"], expected: ["destructive", "secret"] },
  { command: undefined, expected: ["unknown"] },
  { command: "echo toy", expected: ["unknown"] },
])("mirrors a pending execute as a non-decision over HTTP ($expected)", async ({ command, expected }) => {
  const store = new DaemonStore(":memory:");
  const bodies: string[] = [];
  const transport = createRelayTransport({
    cfg: { apiUrl: "https://braavolabs.com/api/v1", token: "synthetic" },
    fetchImpl: async (_url, init) => {
      bodies.push(String(init?.body));
      return Response.json({ success: true }, { status: 202 });
    },
  });
  const bridge = new RelayBridge({
    register: async () => ({ sessionId: "fixture" }),
    subscribeCommands: () => () => {},
    postEvent: transport.postEvent,
  }, { onSteer() {}, async onKill() {}, async onApprove() {}, async onReject() {} });
  try {
    await bridge.start({ surface: "cli" });
    const company = store.createCompany({ name: "Test" });
    const agent = store.createAgent({ companyId: company.id, name: "toy", role: "test", provider: "ACP", model: "test", engine: "codex" });
    const center = new ApprovalCenter(store);
    let id = "";
    center.observe({ onRequest: info => { id = info.id; } });
    const relay = new RelayApprovals(center, bridge);
    const answer = center.ask(agent, null, { id: "call", title: "rm toy password", paths: ["/private/toy"], tool: "execute" }, command);
    const ref = id.slice(0, 11);
    const event = JSON.parse(bodies[0]);
    expect(event).toEqual({ type: "approval-request", kind: "command-review.v1", actionId: "review_" + ref,
      dialogText: "Review on computer only: " + ref, commandRisks: expected });
    expect(await relay.remote(event.actionId, "allow")).toBe("unknown");
    expect(await relay.remote(id, "allow")).toBe("local-only");
    expect(center.decide(id, "reject", "local")).toBe(true);
    expect(await answer).toMatchObject({ decision: "reject" });
    expect(bodies.join("")).not.toMatch(/toy|private|password|\.env/);
  } finally {
    await bridge.stop();
    store.close();
  }
});
