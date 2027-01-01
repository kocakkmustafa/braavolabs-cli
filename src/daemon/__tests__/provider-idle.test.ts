import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import { collectStream } from "../../core/stream";
import { prepareCall } from "../provider";

const ends: (() => void)[] = [];
afterEach(() => { while (ends.length) ends.pop()!(); });

/** A model in a program of its own: this one stands still in the test. It hangs up on a connection that is quiet for 1.5 s, as every server does after a while. */
async function model(): Promise<string> {
  const child = spawn(process.execPath, ["-e", `
    const answer = 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\\n\\ndata: [DONE]\\n\\n';
    const server = require("node:http").createServer((req, res) => { req.resume(); req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream", "keep-alive": "timeout=60" }); res.end(answer);
      clearTimeout(req.socket.quiet); req.socket.quiet = setTimeout(() => req.socket.destroy(), 1_500);
    }); });
    server.listen(0, "127.0.0.1", () => console.log(server.address().port));`], { stdio: ["ignore", "pipe", "inherit"] });
  ends.push(() => child.kill());
  const [port] = await once(child.stdout!, "data") as [Buffer];
  return `http://127.0.0.1:${String(port).trim()}/`;
}

it("a call after the program stood still does not go out on a connection that the other side closed meanwhile", async () => {
  const url = await model();
  const call = prepareCall({ provider: "GROQ", model: "made-up" }, { keys: { get: () => "gsk-made-up-0123456789" }, fetchImpl: (_url, init) => fetch(url, init) });
  if (!call.ok) throw new Error(call.message);
  for (const still of [1_000, 1_000, 2_500, 0]) {
    expect((await collectStream(call.stream({ messages: [{ role: "user", content: "x" }] }, AbortSignal.timeout(10_000)))).text).toBe("ok");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, still); // as while git writes the memory down
  }
});
