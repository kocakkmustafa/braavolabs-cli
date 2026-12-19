import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transferTeamFile } from "../team-file";

const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test" };
afterEach(() => vi.unstubAllGlobals());

it("round trips exact bytes only with explicit consent, without overwrites or foreign uploads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "team-file-"));
  const path = join(dir, "team.json");
  const file = JSON.stringify({ format:"braavo.team.v1", snapshot:{
    schemaVersion:1, name:"Editorial", description:null, primitives:[], memorySeeds:[], agents:[], pipelines:[],
  } });
  const send = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/users/me")) return Response.json({ role:"OWNER", tenant:{ id:"tenant" } });
    if (url.endsWith("/file/export")) return Response.json({ file });
    expect(JSON.parse(String(init.body))).toEqual({ file, confirm:true });
    return Response.json({ companyId:"new", status:"DRAFT", setupRequired:{ reviewBindings:true, prompts:false } }, { status:201 });
  });
  vi.stubGlobal("fetch", send);
  try {
    const save = ["export","tenant",path,"company","--confirm"];
    const load = ["import","tenant",path,"--confirm"];
    await transferTeamFile(cfg, save);
    expect(await readFile(path, "utf8")).toBe(file);
    await expect(transferTeamFile(cfg, save)).rejects.toThrow();
    expect(await transferTeamFile(cfg, load)).toMatchObject({ companyId:"new", status:"DRAFT" });
    send.mockClear();
    await expect(transferTeamFile(cfg, load.slice(0,-1))).rejects.toThrow();
    await writeFile(path, file.replace("{", '{"credentials":"private",'));
    await expect(transferTeamFile(cfg, load)).rejects.toThrow();
    await writeFile(path, file.replace('"description":null', '"description":"token=private"'));
    await expect(transferTeamFile(cfg, load)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  } finally { await rm(dir, { recursive:true }); }
});
