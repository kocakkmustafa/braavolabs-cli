// Installed-command check for a throwaway machine: runs the `braavo` on PATH, the way a person would type it.
// Usage (CI only, it writes to the real home folder and credential store): node scripts/device-smoke.mjs
import { exec } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.CI) {
  console.error("This check writes to the home folder and the credential store: run it on a throwaway machine (CI=1).");
  process.exit(2);
}
let failed = 0;
const braavo = (args) =>
  new Promise((done) => {
    exec(`braavo ${args}`, { timeout: 90_000, env: { ...process.env, NO_COLOR: "1" } }, (error, stdout, stderr) =>
      done({ code: error ? (error.code ?? "killed") : 0, out: `${stdout}${stderr}` }));
  });
async function check(name, args, expect, code = 0) {
  const result = await braavo(args);
  const ok = result.code === code && expect.test(result.out);
  console.log(`${ok ? "passed" : "FAILED"}: ${name}`);
  if (!ok) {
    failed++;
    console.log(`  braavo ${args}\n  exit ${result.code}\n${result.out.slice(0, 2000)}`);
  }
  return result;
}

const folder = mkdtempSync(join(tmpdir(), "braavo-device-"));
const server = join(folder, "mcp-server.mjs");
writeFileSync(server, `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === "tools/list"
    ? { tools: [{ name: "device_echo", description: "echo", inputSchema: { type: "object" } }] }
    : { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "device", version: "1" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`);
const model = createServer((request, response) => {
  response.setHeader("content-type", "application/json");
  if (request.url === "/api/tags") return response.end(JSON.stringify({ models: [{ name: "tiny:latest" }] }));
  response.end(JSON.stringify({ model: "tiny:latest", message: { role: "assistant", content: "device-answer-42" }, done: true }));
});
await new Promise((done) => model.listen(0, "127.0.0.1", done));
const host = `http://127.0.0.1:${model.address().port}`;

await check("version", "--version", /^\d+\.\d+\.\d+/);
await check("help", "--help", /braavo login/);
await check("write the configuration", "init --json", /"configPath"/);
await check("store a made-up key", "keys add openai --key sk-test-not-a-real-key", /Stored openai key/);
const listed = await check("list the key without showing it", "keys list", /openai/);
if (listed.out.includes("sk-test-not-a-real-key")) {
  failed++;
  console.log("FAILED: the key list shows the whole key");
}
const inFile = /plaintext file/.test(listed.out);
console.log(`  store: ${inFile ? "protected file" : "system credential store"}`);
if (inFile && process.platform === "darwin") {
  failed++;
  console.log("FAILED: on macOS the key belongs in the Keychain, not in a file");
}
await check("remove the key", "keys rm openai", /Removed openai key/);
await check("ask a local model", `local "hello" --model tiny:latest --host ${host}`, /device-answer-42/);
await check("add a tool server", `mcp add device -- node "${server}"`, /device/);
await check("list its tools", "mcp tools device", /device_echo/);
await check("remove the tool server", "mcp rm device", /device/);
await check("start the background service", "daemon start", /Daemon running/);
await check("the background service answers", "daemon status", /Daemon running/);
await check("stop the background service", "daemon stop", /Daemon stopped/);
model.close();
console.log(failed ? `${failed} check(s) FAILED` : "all checks passed");
process.exit(failed ? 1 : 0);
