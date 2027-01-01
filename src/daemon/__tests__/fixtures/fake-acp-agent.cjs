// A minimal ACP agent for tests: speaks JSON-RPC on stdio like `gemini --acp`.
// SCENARIO: "work" (default) · "crash" (exits during the prompt) · "silent" (never answers the prompt) · "auth" (needs authenticate first).
const scenario = process.env.GEMINI_CLI_FAKE_ACP_SCENARIO || "work";
// "stubborn" (BRA-231): ignores SIGTERM and session/cancel, never leaves on stdin end, and starts a grandchild that also ignores SIGTERM;
// the pids go to GEMINI_CLI_FAKE_ACP_PIDFILE. Only a SIGKILL of the whole process group ends it.
if (scenario === "stubborn") process.on("SIGTERM", () => {});
// With GEMINI_CLI_FAKE_ACP_DETACHED the grandchild does not end with its parent on Windows either (Node ties ordinary children to itself there).
// BRA-364: safety net so a stubborn fixture can never outlive a failed or killed test run (only SIGKILL gets it earlier).
if (scenario === "stubborn") setTimeout(() => process.kill(process.pid, "SIGKILL"), 60_000).unref();
let buffer = "";
let nextId = 1000;
let prompted; // "polite": starts a grandchild as well, answers a cancel with "cancelled" and leaves when its input ends
let signedIn = scenario !== "auth";
const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const update = (sessionId, u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
const ask = (sessionId, toolCall) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId, toolCall, options: [
    { optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" },
  ] } });
});

async function prompt(id, params) {
  const s = params.sessionId;
  const text = params.prompt.map((p) => p.text).join("\n");
  process.stderr.write(`prompt received (${text.length} chars)\n`);
  if (scenario === "crash") { process.exit(3); }
  if (scenario === "disconnect") {
    void ask(s, { toolCallId: "pending", kind: "execute" });
    process.stdout.write("", () => process.exit(3));
    return;
  }
  if (scenario === "collision") {
    const outcomes = [];
    waiting.set(nextId, reply => {
      outcomes.push(reply.outcome.outcome);
      if (outcomes.length === 2) {
        update(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: outcomes.join(",") } });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }
    });
    for (const sessionId of [s, "foreign"]) send({ jsonrpc: "2.0", id: nextId, method: "session/request_permission",
      params: { sessionId, toolCall: { toolCallId: "same", kind: "execute" }, options: [{ optionId: "yes", kind: "allow_once" }] } });
    return;
  }
  if (scenario === "scope") {
    const call = { toolCallId: "once", kind: "execute" };
    update("foreign", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "foreign" } });
    const outcomes = [];
    for (const session of ["foreign", s, s]) {
      const reply = await ask(session, call);
      outcomes.push(reply.outcome.optionId ?? reply.outcome.outcome);
    }
    nextId = 1001;
    const replay = await ask(s, { toolCallId: "another", kind: "execute" });
    outcomes.push(replay.outcome.outcome);
    update(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: outcomes.join(",") } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }
  if (scenario === "silent") {
    // Tells the test the prompt arrived, so it can start the time limit only now (no dependence on how fast this process started).
    if (process.env.GEMINI_CLI_FAKE_ACP_PROMPTFILE) require("node:fs").writeFileSync(process.env.GEMINI_CLI_FAKE_ACP_PROMPTFILE, "prompt");
    return;
  }
  if (scenario === "stubborn" || scenario === "polite") {
    if (scenario === "polite") prompted = id;
    const kid = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);setTimeout(()=>process.kill(process.pid,'SIGKILL'),60000)"], { stdio: "ignore", detached: !!process.env.GEMINI_CLI_FAKE_ACP_DETACHED });
    if (process.env.GEMINI_CLI_FAKE_ACP_PIDFILE) require("node:fs").writeFileSync(process.env.GEMINI_CLI_FAKE_ACP_PIDFILE, `${process.pid} ${kid.pid}`);
    setInterval(() => {}, 1000);
    return;
  }
  update(s, { sessionUpdate: "plan", entries: [{ content: "Read notes", priority: "high", status: "completed" }, { content: "Update notes", priority: "high", status: "pending" }] });
  update(s, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read notes.md", kind: "read", status: "completed", locations: [{ path: "notes.md" }] });
  const edit = await ask(s, { toolCallId: "t2", title: "Edit notes.md", kind: "edit", locations: [{ path: "notes.md" }] });
  if (edit.outcome.optionId === "yes") {
    update(s, { sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit notes.md", kind: "edit", status: "in_progress", locations: [{ path: "notes.md" }] });
    update(s, { sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed", content: [{ type: "diff", path: "notes.md", oldText: "old", newText: "new line\nsecond" }] });
  }
  const run = await ask(s, { toolCallId: "t3", title: "rm -rf build", kind: "execute" });
  update(s, { sessionUpdate: "tool_call_update", toolCallId: "t3", status: run.outcome.optionId === "yes" ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: run.outcome.optionId === "yes" ? "removed" : "not allowed" } }] });
  const outside = await ask(s, { toolCallId: "t4", title: "Read /etc/hosts", kind: "read", locations: [{ path: "/etc/hosts" }] });
  if (scenario === "fetch") await ask(s, { toolCallId: "t5", title: "Fetch https://example.invalid/page", kind: "fetch" });
  update(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: notes updated" } });
  update(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `; outside read ${outside.outcome.optionId === "yes" ? "allowed" : "refused"}.` } });
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let cut;
  while ((cut = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, cut); buffer = buffer.slice(cut + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined && m.method === undefined) { const r = waiting.get(m.id); if (scenario !== "collision") waiting.delete(m.id); r && r(m.result); continue; }
    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: "oauth-personal", name: "Google" }, { id: "api-key", name: "Key" }] } });
    else if (m.method === "authenticate") { signedIn = m.params.methodId === "oauth-personal"; send({ jsonrpc: "2.0", id: m.id, result: {} }); }
    else if (m.method === "session/new" && scenario === "slownew") setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } }), 700); // BRA-231: Stop lands while session/new is in flight
    else if (m.method === "session/new") send(signedIn ? { jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } } : { jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Authentication required" } });
    else if (m.method === "session/prompt") { if (process.env.GEMINI_CLI_FAKE_ACP_PROMPTFILE) require("node:fs").writeFileSync(process.env.GEMINI_CLI_FAKE_ACP_PROMPTFILE, "prompt"); void prompt(m.id, m.params); }
    else if (m.method === "session/cancel" && scenario === "polite") send({ jsonrpc: "2.0", id: prompted, result: { stopReason: "cancelled" } });
    else if (m.method === "session/cancel") { if (scenario !== "stubborn" && scenario !== "slownew" && !process.env.GEMINI_CLI_FAKE_ACP_IGNORE_CANCEL) process.exit(0); }
  }
});
process.stdin.on("end", () => { if (scenario !== "stubborn") process.exit(0); });
