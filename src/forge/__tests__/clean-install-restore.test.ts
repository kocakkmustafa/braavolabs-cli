import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { transferTeamFile } from "../../team-file";
import { loadConfig, saveConfig } from "../config";
import { setSecretBackend } from "../secret-store";

const apiUrl = "https://braavolabs.com/api/v1";
function freshProfile() {
  const dir = mkdtempSync(join(tmpdir(), "braavo-restore-"));
  const path = join(dir, "config.json");
  const secrets = new Map<string, string>();
  setSecretBackend({
    get: (_, key) => secrets.get(key) ?? null,
    set: (_, key, value) => {
      secrets.set(key, value);
    },
    delete: (_, key) => secrets.delete(key),
  });
  return { path, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

afterEach(() => {
  setSecretBackend(undefined);
  vi.unstubAllGlobals();
});

it("does not install into a replacement profile even when the tenant is unchanged", async () => {
  const profile = freshProfile();
  try {
    const { path } = profile;
    const file = path + ".backup.json";
    writeFileSync(file, backup);
    const request = ["import", "target", file, "--confirm"];
    const send = vi.fn(async () => {
      saveConfig({ apiUrl, token: "replacement" }, path);
      return Response.json({ role: "OWNER", tenant: { id: "target" } });
    });
    vi.stubGlobal("fetch", send);
    await expect(transferTeamFile(loadConfig(path), request)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    saveConfig({ apiUrl, token: "recipient" }, path);
    await expect(transferTeamFile(loadConfig(path), request)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(loadConfig(path).token).toBe("replacement");
    expect(readFileSync(path, "utf8")).not.toContain("replacement");
  } finally {
    profile.dispose();
  }
});

// Captured from the local /file/export route with a synthetic hierarchical team.
const backup = JSON.stringify({
  format: "braavo.team.v1",
  snapshot: {
    schemaVersion: 1,
    name: "Editorial",
    description: null,
    primitives: [],
    agents: [
      {
        handle: "agent-1",
        name: "Lead",
        role: "manager",
        systemPrompt: "[redacted]",
        model: "claude-sonnet-4-20250514",
        maxTokens: 4096,
        tools: [],
      },
      {
        handle: "agent-2",
        name: "Writer",
        role: "writer",
        systemPrompt: "[redacted]",
        model: "claude-sonnet-4-20250514",
        maxTokens: 4096,
        tools: [],
      },
    ],
    pipelines: [
      {
        name: "Weekly",
        trigger: "SCHEDULED",
        schedule: "0 9 * * 2",
        pipelineType: "HIERARCHICAL",
        managerAgentHandle: "agent-1",
        maxDelegationDepth: 3,
        steps: [
          {
            name: "Draft",
            agentRole: "writer",
            order: 1,
          },
        ],
        config: {},
      },
    ],
    memorySeeds: [],
  },
});

it("restores a portable file without changing the destination profile or retrying failed writes", async () => {
  const profile = freshProfile();
  try {
    const { path } = profile;
    const file = path + ".backup.json";
    const args = ["import", "new", file, "--confirm"];
    saveConfig({ apiUrl, token: "recipient" }, path);
    const original = readFileSync(path, "utf8");
    const writes: unknown[] = [];
    let fail = true;
    const send = vi.fn(async (url: string, init: RequestInit) => {
      if (url === apiUrl + "/users/me") return Response.json({ role: "OWNER", tenant: { id: "new" } });
      writes.push([url, init.method, JSON.parse(String(init.body))]);
      if (fail) return Response.json({}, { status: 500 });
      return Response.json(
        { companyId: "draft", status: "DRAFT", slug: "team", setupRequired: { prompts: true, reviewBindings: true } },
        { status: 201 },
      );
    });
    vi.stubGlobal("fetch", send);
    for (const invalid of [
      backup.slice(0, -1),
      backup.replace("team.v1", "team.v99"),
      backup.replace('"schemaVersion":1', '"schemaVersion":99'),
    ]) {
      writeFileSync(file, invalid);
      await expect(transferTeamFile(loadConfig(path), args)).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
    writeFileSync(file, backup);
    await expect(transferTeamFile(loadConfig(path), args)).rejects.toThrow();
    const write = [apiUrl + "/marketplace/templates/file/import", "POST", { file: backup, confirm: true }];
    expect(writes).toEqual([write]);
    expect(readFileSync(path, "utf8")).toBe(original);
    fail = false;
    expect(await transferTeamFile(loadConfig(path), args)).toEqual({
      companyId: "draft",
      status: "DRAFT",
      prompts: true,
      reviewBindings: true,
    });
    expect(writes).toEqual([write, write]);
    expect(readFileSync(file, "utf8")).toBe(backup);
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(loadConfig(path)).toMatchObject({ apiUrl, token: "recipient" });
  } finally {
    profile.dispose();
  }
});
