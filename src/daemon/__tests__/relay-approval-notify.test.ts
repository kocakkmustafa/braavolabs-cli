import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { DaemonStore } from "../store";
import { ApprovalCenter } from "../workers";
import { RelayApprovals, approvalRef } from "../relay-approval";

// Exercise the actual daemon wiring without starting a daemon, reaching a
// device or importing a real notification backend.
function daemonNotifications(store: DaemonStore, audit: (text: string) => void, execFile: () => void) {
  const source = readFileSync(join(process.cwd(), "src/braavo.ts"), "utf8");
  const start = source.indexOf("let relayAudit:");
  const end = source.indexOf("const { runTask }", start);
  const approval = source.match(/const approvals = new ApprovalCenter\(store, .*?\);/);
  if (start < 0 || end <= start || !approval) throw Error("Missing daemon notification setup");
  const compiled = ts.transpileModule([
    source.slice(start, end), approval[0], "relayAudit = audit;", "({ notify, approvals });",
  ].join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  return runInNewContext(compiled, {
    process: { platform: "darwin" }, store, ApprovalCenter, managed: null, registryKey: undefined, audit, daemon: undefined,
    require: (name: string) => {
      if (name !== "node:child_process") throw Error("Unexpected notification dependency");
      return { execFile };
    },
  }) as { notify: (title: string, body: string) => void; approvals: ApprovalCenter };
}

it("sends the phone only the protected approval notice and still mirrors unrelated notifications", async () => {
  const store = new DaemonStore(":memory:");
  try {
    const company = store.createCompany({ name: "Test" });
    const agent = store.createAgent({ companyId: company.id, name: "Helper", role: "test", provider: "ACP", model: "test", engine: "codex" });
    const lines: string[] = [];
    const execFile = vi.fn();
    const { approvals, notify } = daemonNotifications(store, text => lines.push(text), execFile);
    const relay = new RelayApprovals(approvals, {
      getSessionId: () => "session",
      async emitApprovalRequest(_id, _kind, text) { lines.push(text); },
      async emitAudit(text) { lines.push(text); },
    });
    const answer = approvals.ask(agent, null, { id: "call", tool: "fetch", title: "TOKEN=toy7", paths: [] });
    const id = store.listApprovals(company.id)[0].id;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(approvalRef(id));
    await relay.remote(id, "reject");
    await answer;
    expect(lines.join(" ")).not.toContain("toy7");
    expect(execFile).toHaveBeenCalledOnce();
    notify("Report", "ready");
    expect(lines.at(-1)).toBe("Report: ready");
  } finally { store.close(); }
});
