import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it, vi, afterEach } from "vitest";
import { ChatEditor, chatLabels, runChat } from "../run-chat";
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("uses authenticated run chat HTTP, preserves a stale draft and only replaces on explicit reconciliation", async () => {
  const row = { id: "mine", role: "USER", mine: true, revision: 1, content: "before" };
  const calls: unknown[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push([req.method, req.url, req.headers.authorization, raw && JSON.parse(raw)]);
    res.setHeader("Content-Type", "application/json");
    if (req.method === "PATCH") {
      if (JSON.parse(raw).revision === 1) {
        row.revision = 2;
        row.content = "concurrent";
        res.statusCode = 409;
        res.end(JSON.stringify({ error: "private failure" }));
      } else res.end(JSON.stringify({ messageId: "mine", revision: 3 }));
    } else res.end(JSON.stringify({ messages: [row, { ...row, mine: false }, { ...row, role: "SYSTEM" }, { ...row, revision: 0 }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const apiUrl = "http://127.0.0.1:" + (server.address() as { port: number }).port + "/api/v1";
    const { editRunChat } = await import("../run-chat-command");
    const answers = ["1", "draft", "save", "save", "replace"];
    const lines: string[] = [];
    await editRunChat({ apiUrl, token: "test" }, "job", async () => answers.shift() ?? "q", line => lines.push(line));
    expect(lines.join(" ")).toContain("concurrent");
    expect(lines.filter(line => line.includes("draft")).length).toBeGreaterThan(1);
    expect(lines.join(" ")).not.toContain("private failure");
    expect(answers).toHaveLength(0);
    const path = "/api/v1/runs/job/chat";
    expect(calls).toEqual([
      ["GET", path, "Bearer test", ""],
      ["PATCH", path + "/mine", "Bearer test", { revision: 1, content: "draft" }],
      ["GET", path, "Bearer test", ""],
      ["PATCH", path + "/mine", "Bearer test", { revision: 2, content: "draft" }]
    ]);
  } finally { server.close(); server.closeAllConnections(); }
});

it("blocks blind retries when refresh fails and follows cursors to recover", async () => {
  const row = { id: "mine", role: "USER", mine: true, revision: 1, content: "before" };
  const request = vi.fn().mockResolvedValueOnce({ messages: [row] }).mockRejectedValueOnce({ status: 409 })
    .mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({ messages: [], nextCursor: "older" })
    .mockResolvedValueOnce({ messages: [{ ...row, revision: 4 }] });
  const editor = new ChatEditor(runChat("job", request), chatLabels("en"));
  await editor.act("page");
  editor.select(editor.rows[0]);
  editor.draft = "keep";
  await editor.act("save");
  expect(editor.status).not.toContain("private");
  await editor.act("replace");
  expect(request).toHaveBeenCalledTimes(3);
  await editor.act("reload");
  expect(editor.conflict?.revision).toBe(4);
  expect(editor.draft).toBe("keep");
});
