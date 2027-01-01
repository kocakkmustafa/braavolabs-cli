import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_GITHUB_EVENTS, GITHUB_APP_CLIENT_ID, githubClientId, pollRepo, startDeviceFlow } from "../daemon/github";
import { DIRECT_DEFAULT_MODEL, DIRECT_PROVIDERS } from "../forge/direct";

const readme = readFileSync(join(__dirname, "..", "..", "README.md"), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("what the README says about a direct question and the GitHub sign-in", () => {
  it("names the default model of each provider of `braavo direct`", () => {
    const section = readme.split(/^### direct$/m)[1]!.split(/^### /m)[0]!;
    const named = [...section.matchAll(/^\| `(\w+)` \|.*\| `([^`]+)` \|$/gm)].map((m) => [m[1], m[2]]);
    expect(named).toEqual(DIRECT_PROVIDERS.map((p) => [p, DIRECT_DEFAULT_MODEL[p]]));
  });

  // With an app built in, this test and the two places in the README change together.
  it("asks for the client ID of an own GitHub App while none is built in, as the sign-in itself does", async () => {
    expect(GITHUB_APP_CLIENT_ID).toBe("");
    vi.stubEnv("BRAAVO_GITHUB_CLIENT_ID", "");
    const fetchImpl = vi.fn();
    await expect(startDeviceFlow(githubClientId(), fetchImpl)).rejects.toThrow("BRAAVO_GITHUB_CLIENT_ID");
    expect(fetchImpl).not.toHaveBeenCalled();
    vi.stubEnv("BRAAVO_GITHUB_CLIENT_ID", " own-app ");
    expect(githubClientId()).toBe("own-app");

    const offers = readme.split("\n").filter((line) => line.includes("braavo github login"));
    expect(offers).toHaveLength(2);
    for (const line of offers) {
      expect(line).toContain("BRAAVO_GITHUB_CLIENT_ID");
      expect(line).toMatch(/your own GitHub App/);
    }
    expect(readme).not.toContain("the Braavolabs GitHub App's device flow");
  });

  // GitHub's page "Permissions required for GitHub Apps" names these two for the two addresses that a poll asks.
  it("names the permission that an own app needs for each address of a poll with the default events", async () => {
    const asked: string[] = [];
    await pollRepo("acme/app", DEFAULT_GITHUB_EVENTS, {}, "tok", async (url) => {
      asked.push(new URL(url).pathname.replace("/repos/acme/app", ""));
      return { status: 200, headers: { get: () => null }, json: async () => [], text: async () => "" };
    });
    const needs: Record<string, string> = { "/events": "Metadata: read-only", "/actions/runs": "Actions: read-only" };
    expect(asked).toEqual(Object.keys(needs));
    const recipe = readme.split("\n").find((line) => line.startsWith("- **GitHub triggers**"))!;
    for (const path of asked) expect(recipe, path).toContain(needs[path]);
  });
});
