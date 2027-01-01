import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addMcpServer, callServerTool, defaultMcpSpawn, listServerTools, mcpEnv, mcpEnvNames, McpVariableError, parseMcpAdd, type McpServerDef } from "../mcp";

// A stand-in server whose tools are named after the variables it received; no value leaves it.
const SERVER = `
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "names" } }
    : method === "tools/call" ? { content: [{ type: "text", text: process.env[params.name] === "invented-value" ? "as given" : "other" }] }
    : { tools: Object.keys(process.env).map(name => ({ name })) };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;

let folder = "";
let def: McpServerDef;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "braavo-mcp-env-"));
  writeFileSync(join(folder, "server.cjs"), SERVER);
  def = { command: process.execPath, args: [join(folder, "server.cjs")] };
  vi.stubEnv("ANTHROPIC_API_KEY", "invented-value");
  vi.stubEnv("BRAAVO_INVENTED_TOKEN", "invented-value");
  vi.stubEnv("LC_ALL", "C");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});
const received = async (server: McpServerDef) => (await listServerTools(server, defaultMcpSpawn)).map(tool => tool.name);

describe("what a configured tool server gets from the environment", () => {
  it("gets the system names and no other", async () => {
    const names = await received(def);
    expect(names.map(name => name.toUpperCase())).toContain("PATH");
    expect(names).toContain("LC_ALL");
    expect(names).not.toContain("ANTHROPIC_API_KEY");
    expect(names).not.toContain("BRAAVO_INVENTED_TOKEN");
  });

  it("gets a variable that its configuration names, with its value, for a list and for a call", async () => {
    const named = addMcpServer({}, "demo", def.command, def.args, ["BRAAVO_INVENTED_TOKEN"]).demo;
    const names = await received(named);
    expect(names).toContain("BRAAVO_INVENTED_TOKEN");
    expect(names).not.toContain("ANTHROPIC_API_KEY");
    expect((await callServerTool(named, "BRAAVO_INVENTED_TOKEN", {}, defaultMcpSpawn)).content[0].text).toBe("as given");
  });

  it("does not start when a named variable is not set, and says which one", async () => {
    const spawn = vi.fn(defaultMcpSpawn);
    const error = await listServerTools({ ...def, env: ["BRAAVO_INVENTED_TOKEN", "BRAAVO_NOT_THERE"] }, spawn).catch(e => e);
    expect(error).toBeInstanceOf(McpVariableError);
    expect(error.variable).toBe("BRAAVO_NOT_THERE");
    expect(error.message).not.toContain("invented-value");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("knows the names of Windows in any case", () => {
    const source = { Path: "p", SystemRoot: "r", My_Token: "v", OTHER: "o" };
    expect(mcpEnv({ command: "x", args: [], env: ["MY_TOKEN"] }, source, "win32")).toEqual({ Path: "p", SystemRoot: "r", My_Token: "v" });
    expect(() => mcpEnv({ command: "x", args: [], env: ["MY_TOKEN"] }, source, "linux")).toThrow(McpVariableError);
  });

  it("takes a hand-written configuration that is no list of names as an error, not as nothing", () => {
    for (const env of [{ A: "invented-value" }, "A", [1], ["A=invented-value"]] as unknown[])
      expect(() => mcpEnv({ command: "x", args: [], env } as McpServerDef, {})).toThrow(/env/);
  });
});

describe("braavo mcp add --env", () => {
  it("keeps the names, never a value", () => {
    expect(parseMcpAdd(["db", "--env", "DB_TOKEN", "--env=DB_HOST", "--", "serve", "--env", "x"]))
      .toEqual({ name: "db", command: "serve", args: ["--env", "x"], env: ["DB_TOKEN", "DB_HOST"] });
    expect(addMcpServer({}, "db", "serve", [], ["DB_TOKEN"]).db).toEqual({ command: "serve", args: [], env: ["DB_TOKEN"] });
    expect(addMcpServer({}, "db", "serve", []).db).toEqual({ command: "serve", args: [] });
  });
  it.each([["--env", "DB_TOKEN=invented-value"], ["--env=DB_TOKEN=invented-value"], ["--env"], ["--env", "1A"], ["-e", "DB_TOKEN"], ["--evn", "DB_TOKEN"], ["--env", "DB_TOKEN", "second"]])("refuses %s %s without repeating it", (...words) => {
    const parsed = parseMcpAdd(["db", ...words, "--", "serve"]);
    expect(parsed).toEqual({ error: expect.stringContaining("--env <VARIABLE>") });
    expect(JSON.stringify(parsed)).not.toContain("invented-value");
  });
  it("takes no flag for the name", () => {
    expect(parseMcpAdd(["--env", "DB_TOKEN", "db", "--", "serve"])).toEqual({ error: expect.stringContaining("<name>") });
    expect(parseMcpAdd(["-e", "--", "serve"])).toEqual({ error: expect.stringContaining("<name>") });
  });
  it("keeps only valid names of a hand-written entry for showing", () => {
    expect(mcpEnvNames({ command: "x", args: [], env: ["DB_TOKEN", "DB_HOST=invented-value"] })).toEqual(["DB_TOKEN"]);
    expect(mcpEnvNames({ command: "x", args: [], env: "DB=invented-value" } as unknown as McpServerDef)).toEqual([]);
  });
});
