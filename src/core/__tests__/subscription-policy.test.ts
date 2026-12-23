import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  acpLaunchGate,
  acpSurface,
  type LaunchSurface,
  PROVIDER_RULES,
  refusalMessage,
  SURFACE_RULES,
  spawnSurface,
  subscriptionGate,
  VERIFIED_ON,
} from "../subscription-policy";

const SURFACES = Object.keys(SURFACE_RULES) as LaunchSurface[];

describe("subscription policy (MAL-10)", () => {
  it("permits a subscription only for the unmodified Claude Code binary; every other surface is refused without the customer's own key", () => {
    expect(SURFACES.filter((s) => SURFACE_RULES[s].subscriptionPermitted)).toEqual(["spawn:claude"]);
    expect(subscriptionGate("spawn:claude", {})).toEqual({ ok: true, route: "subscription-permitted" });
    for (const s of SURFACES.filter((x) => x !== "spawn:claude")) {
      const r = subscriptionGate(s, {});
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.message).toContain("subscription sign-in is not available");
        expect(r.message).toMatch(/own API key \(set [A-Z_]+/);
        expect(r.message).toContain("braavo local");
      }
    }
  });

  it("maps CLI vendors and ACP engines to their surfaces", () => {
    expect(spawnSurface("claude")).toBe("spawn:claude");
    expect(spawnSurface("codex")).toBe("spawn:codex");
    expect(acpSurface("claude-code")).toBe("acp:claude-code");
    expect(acpSurface("codex")).toBe("acp:codex");
    expect(acpSurface("gemini")).toBe("acp:gemini");
  });

  it("accepts the customer's own key only for the matching provider, and ignores empty values", () => {
    expect(subscriptionGate("acp:codex", { OPENAI_API_KEY: "x" })).toEqual({ ok: true, route: "own-key" });
    expect(subscriptionGate("spawn:codex", { CODEX_API_KEY: "x" })).toEqual({ ok: true, route: "own-key" });
    expect(subscriptionGate("acp:gemini", { GEMINI_API_KEY: "x" })).toEqual({ ok: true, route: "own-key" });
    expect(subscriptionGate("acp:gemini", { GOOGLE_API_KEY: "x" })).toEqual({ ok: true, route: "own-key" });
    expect(subscriptionGate("acp:claude-code", { ANTHROPIC_API_KEY: "x" })).toEqual({ ok: true, route: "own-key" });
    // A key for another provider proves nothing (Groq BYOK proves nothing for a subscription either).
    expect(subscriptionGate("acp:codex", { ANTHROPIC_API_KEY: "x", GROQ_API_KEY: "x" }).ok).toBe(false);
    expect(subscriptionGate("acp:gemini", { OPENAI_API_KEY: "x" }).ok).toBe(false);
    expect(subscriptionGate("acp:codex", { OPENAI_API_KEY: "   ", CODEX_API_KEY: "" }).ok).toBe(false);
  });

  it("accepts the customer's own cloud provider only when its flag is switched on", () => {
    expect(subscriptionGate("acp:claude-code", { CLAUDE_CODE_USE_BEDROCK: "1" })).toEqual({
      ok: true,
      route: "own-cloud-provider",
    });
    expect(subscriptionGate("acp:gemini", { GOOGLE_GENAI_USE_VERTEXAI: "true" })).toEqual({
      ok: true,
      route: "own-cloud-provider",
    });
    expect(subscriptionGate("acp:claude-code", { CLAUDE_CODE_USE_VERTEX: "0" }).ok).toBe(false);
    expect(subscriptionGate("acp:gemini", { GOOGLE_GENAI_USE_VERTEXAI: "false" }).ok).toBe(false);
  });

  it("fails closed on an unknown surface", () => {
    expect(
      subscriptionGate("acp:other" as LaunchSurface, {
        OPENAI_API_KEY: "x",
        ANTHROPIC_API_KEY: "x",
        GEMINI_API_KEY: "x",
      }).ok,
    ).toBe(false);
  });

  it("never echoes a credential value in a refusal", () => {
    const secret = "sk-should-never-appear";
    const r = subscriptionGate("acp:codex", { ANTHROPIC_API_KEY: secret });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).not.toContain(secret);
    for (const s of SURFACES) expect(refusalMessage(s)).not.toMatch(/sk-|AIza/);
  });

  it("keeps the dated provider table in docs in step with the code", () => {
    const doc = readFileSync(join(__dirname, "..", "..", "..", "docs", "subscription-policy.md"), "utf8");
    expect(doc).toContain(`Verified ${VERIFIED_ON}`);
    for (const s of SURFACES) {
      const row = doc.split("\n").find((l) => l.includes(`\`${s}\``));
      expect(row, s).toBeTruthy();
      expect(row).toContain(SURFACE_RULES[s].subscriptionPermitted ? "PERMITTED" : "REFUSED");
    }
    for (const p of Object.values(PROVIDER_RULES)) for (const k of p.keyEnv) expect(doc).toContain(k);
  });

  it("refuses bridged spawn claude without the customer's own key", () => {
    expect(spawnSurface("claude", true)).toBe("spawn:claude-bridged");
    expect(spawnSurface("codex", true)).toBe("spawn:codex");
    expect(subscriptionGate("spawn:claude-bridged", {}).ok).toBe(false);
    expect(subscriptionGate("spawn:claude-bridged", { ANTHROPIC_API_KEY: "x" })).toEqual({
      ok: true,
      route: "own-key",
    });
  });

  it("allows only the verified default launchers for CLI employees", () => {
    const defaults = {
      "claude-code": { command: "claude-code-acp", args: [] },
      codex: { command: "codex-acp", args: [] },
      gemini: { command: "gemini", args: ["--acp"] },
    };
    const env = { GEMINI_API_KEY: "x", OPENAI_API_KEY: "x" };
    expect(acpLaunchGate("gemini", defaults.gemini, defaults, env).ok).toBe(true);
    // codex-acp: refused even on an own key until it is proven that it takes the forced API login in its own home
    // (it would otherwise log out the person's saved ChatGPT login; return of 2026-12-22 21:06).
    const codexAcp = acpLaunchGate("codex", { command: "/opt/bin/codex-acp", args: [] }, defaults, env);
    expect(codexAcp.ok).toBe(false);
    // the same words with and without a key: nobody is sent to set a key that would not help
    for (const e of [env, {}]) {
      const r = acpLaunchGate("codex", defaults.codex, defaults, e);
      expect(!r.ok && r.unavailable).toBe(true);
      expect(!r.ok && r.message).toMatch(/^The codex employee route is not available yet/);
    }
    expect(acpLaunchGate("gemini", { command: "agy", args: ["acp"] }, defaults, env).ok).toBe(false);
    expect(acpLaunchGate("gemini", { command: "claude-code-acp", args: [] }, defaults, env).ok).toBe(false);
    expect(acpLaunchGate("gemini", { command: "gemini", args: [] }, defaults, env).ok).toBe(false);
    expect(acpLaunchGate("gemini", defaults.gemini, defaults, {}).ok).toBe(false);
  });
});

describe("codex start arguments (MAL-10)", () => {
  it("knows a login setting from a prompt with the same words", async () => {
    const { overridesLoginMethod } = await import("../subscription-policy");
    const x = 'forced_login_method="chatgpt"';
    for (const a of [
      ["-c", x],
      ["--config", x],
      [`--config=${x}`],
      [`-c${x}`],
      ["-qc", x],
      ["exec", "-c", "Forced_Login_Method=1"],
    ])
      expect(overridesLoginMethod(a), a.join(" ")).toBe(true);
    for (const a of [
      ["exec", "--json", `why ${x}?`],
      [x],
      ["exec", "--", `- explain ${x}`],
      ["-c", "model=o3", `why ${x}?`],
    ])
      expect(overridesLoginMethod(a), a.join(" ")).toBe(false);
  });
  it("finds app-server behind the settings in front of it, and nothing else", async () => {
    const { CODEX_FORCED_API_LOGIN: f, isCodexAppServer } = await import("../subscription-policy");
    for (const a of [
      ["app-server"],
      [...f, "app-server"],
      [...f, "-c", "a=1", "--config=b=2", "-cc=3", "app-server", "--x"],
    ])
      expect(isCodexAppServer(a), a.join(" ")).toBe(true);
    for (const a of [[...f], [...f, "exec", "app-server"], ["-c", "app-server"], []])
      expect(isCodexAppServer(a), a.join(" ")).toBe(false);
  });
});

describe("sign-in screen options (EK4-03)", () => {
  it("offers a subscription only for the surfaces the table permits", async () => {
    const m = await import("../subscription-policy");
    expect(m.signInOption("claude").subscription).toBe(true);
    expect(m.signInOption("codex").subscription).toBe(false);
    for (const v of ["claude", "codex"] as const) {
      expect(m.signInOption(v).subscription).toBe(m.SURFACE_RULES[m.spawnSurface(v)].subscriptionPermitted);
    }
  });
  it("claude line mentions the own-key need for --bridge; codex line points to key or local model", async () => {
    const m = await import("../subscription-policy");
    const c = m.signInLine("claude");
    expect(c).toContain("subscription");
    expect(c).toContain("--bridge needs your own API key (set ANTHROPIC_API_KEY)");
    const x = m.signInLine("codex");
    expect(x).toContain("no subscription sign-in");
    expect(x).toContain("OPENAI_API_KEY or CODEX_API_KEY");
    expect(x).toContain("braavo local");
  });
});
