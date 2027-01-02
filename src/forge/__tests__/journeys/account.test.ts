/** Journeys of a person's own account and key: sign in and out (J04), first answer with their own key (J05). */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EXIT } from "../../exit-codes";
import { builtCli, world, type World } from "./harness";

let cli: ReturnType<typeof builtCli>;
let open: World | undefined;
beforeAll(() => { cli = builtCli(); }, 90_000);
afterAll(() => cli?.remove());
afterEach(async () => { await open?.close(); open = undefined; });

describe("journey: sign in, work, sign out (J04)", () => {
  it("signs in with a mail and password, is known, and is unknown again after signing out", async () => {
    open = await world(({ path, body, auth }) => {
      if (path === "/api/v1/auth/login") return body.password === "made-up-password"
        ? { body: { token: "made-up-access", refreshToken: "made-up-refresh", user: { email: body.email }, tenant: { name: "Made Up" } } }
        : { status: 401, body: { error: "Invalid credentials" } };
      if (path === "/api/v1/users/me" && auth === "Bearer made-up-access") return { body: { email: "person@example.invalid", tenant: { name: "Made Up", plan: "FREE" } } };
      if (path === "/api/v1/auth/logout") return { body: { success: true } };
      return undefined;
    });
    const pc = cli.computer(open);
    const login = (password: string) => pc.run(["login", "--email", "person@example.invalid", "--password", password]);
    expect((await login("another-made-up-one")).status).toBe(EXIT.AUTH);
    expect((await pc.run(["whoami"])).status).toBe(EXIT.AUTH);
    expect((await login("made-up-password")).stdout).toContain("person@example.invalid");
    expect((await pc.run(["whoami"])).stdout).toContain("Made Up");
    expect((await pc.run(["logout"])).status).toBe(EXIT.OK);
    expect(open.calls.at(-1)).toMatchObject({ path: "/api/v1/auth/logout", body: { refreshToken: "made-up-refresh" } });
    expect((await pc.run(["whoami"])).status).toBe(EXIT.AUTH);
  }, 60_000);
});

describe("journey: add your own key and get a first answer (J05)", () => {
  it("stores the key, asks the provider with it without a platform account, and removes it", async () => {
    open = await world(({ path }) => path === "/outside/api.openai.com/v1/chat/completions"
      ? { body: { choices: [{ message: { content: "A made-up first answer." } }] } } : undefined);
    const pc = cli.computer(open);
    const key = "sk-made-up-0123456789";
    expect((await pc.run(["direct", "openai", "hello"])).status).not.toBe(EXIT.OK);
    expect((await pc.run(["keys", "add", "openai"], { env: { BRAAVO_KEY: key } })).status).toBe(EXIT.OK);
    const listed = await pc.run(["keys", "list"]);
    expect(listed.stdout).toMatch(/openai/i);
    expect(listed.stdout).not.toContain(key);
    const asked = await pc.run(["direct", "openai", "hello"]);
    expect(asked.stdout, asked.stderr + JSON.stringify(open.calls)).toContain("A made-up first answer.");
    expect(open.calls).toMatchObject([{ auth: `Bearer ${key}` }]);
    // The name typed with capitals is the same provider.
    const again = await pc.run(["direct", "OpenAI", "hello"]);
    expect(again.stdout, again.stderr).toContain("A made-up first answer.");
    const fixed = await pc.run(["fix", "--cmd", "node -e process.exit(1)", "--via", "direct", "--provider", "OpenAI"]);
    expect(open.calls, fixed.stderr).toHaveLength(3);
    expect((await pc.run(["keys", "rm", "openai"])).status).toBe(EXIT.OK);
    expect((await pc.run(["direct", "openai", "hello"])).status).not.toBe(EXIT.OK);
    expect(open.calls).toHaveLength(3);
  }, 60_000);
});
