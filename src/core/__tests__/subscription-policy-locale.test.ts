import { afterEach, describe, expect, it } from "vitest";
import { catalogue, LOCALES, setLocale } from "../../forge/locale";
import {
  acpLaunchGate,
  type LaunchSurface,
  PROVIDER_RULES,
  refusalMessage,
  SURFACE_RULES,
  signInLine,
} from "../subscription-policy";

// EK4-03: the sign-in text of the MAL-10 policy is read by people in 14 languages.
const SURFACES = Object.keys(SURFACE_RULES) as LaunchSurface[];
const others = LOCALES.filter((l) => l !== "en");
const DEFAULTS = {
  "claude-code": { command: "claude-code-acp", args: [] },
  codex: { command: "codex-acp", args: [] },
  gemini: { command: "gemini", args: ["--acp"] },
};
const custom = () => acpLaunchGate("gemini", { command: "agy", args: [] }, DEFAULTS, {});
const codexEmployee = () => acpLaunchGate("codex", DEFAULTS.codex, DEFAULTS, {});

describe("sign-in text in every language (EK4-03)", () => {
  afterEach(() => setLocale("en"));

  it("has a catalogue row for the reason of every launch surface", () => {
    for (const s of SURFACES)
      for (const l of LOCALES) expect(catalogue[l][SURFACE_RULES[s].basis], `${l}:${s}`).toBeTruthy();
  });

  it("translates the refusal, the custom-launcher refusal and the sign-in lines in all 13 other locales", () => {
    const refusalEn = SURFACES.map((s) => refusalMessage(s));
    const lineEn = [signInLine("claude"), signInLine("codex")];
    const customEn = custom();
    const codexEn = codexEmployee();
    expect(customEn.ok).toBe(false);
    for (const l of others) {
      setLocale(l);
      SURFACES.forEach((s, i) => {
        const m = refusalMessage(s);
        expect(m, `${l}:${s}`).not.toBe(refusalEn[i]);
        expect(m).not.toContain("subscription sign-in is not available");
        // the key variable names and the local command are never translated
        expect(m).toContain(PROVIDER_RULES[SURFACE_RULES[s].provider].keyEnv[0]);
        expect(m).toContain("braavo local");
      });
      expect(signInLine("claude"), l).not.toBe(lineEn[0]);
      expect(signInLine("codex"), l).not.toBe(lineEn[1]);
      const c = custom();
      expect(c.ok, l).toBe(false);
      expect(!c.ok && c.message, l).not.toBe(!customEn.ok && customEn.message);
      const x = codexEmployee();
      expect(!x.ok && x.message, l).not.toBe(!codexEn.ok && codexEn.message);
    }
  });

  it("has all 14 texts of the codex start and its refusals, with the same placeholders", () => {
    const rows = Object.keys(catalogue.en).filter((k) => /^codex (starts with|is not started)/.test(k));
    expect(rows).toHaveLength(6);
    // the kept key: said before the start, with the file to delete
    rows.push(
      ...Object.keys(catalogue.en).filter((k) => k.startsWith("The interactive screen may ask for the key once.")),
    );
    expect(rows).toHaveLength(7);
    expect(rows[6]).toContain("{0}");
    for (const k of rows)
      for (const l of others) {
        expect(catalogue[l][k], `${l}: ${k}`).toBeTruthy();
        expect(catalogue[l][k], `${l}: ${k}`).not.toBe(k);
        expect(catalogue[l][k].match(/\{\d\}/g) ?? [], `${l}: ${k}`).toEqual(k.match(/\{\d\}/g) ?? []);
      }
  });

  it("keeps the English text as before when the language is English", () => {
    setLocale("en");
    expect(refusalMessage("spawn:codex")).toBe(
      `OpenAI (ChatGPT / Codex) subscription sign-in is not available in Braavolabs: ${SURFACE_RULES["spawn:codex"].basis}. Use your own API key (set OPENAI_API_KEY or CODEX_API_KEY) or a local model (braavo local "<question>").`,
    );
    expect(signInLine("claude")).toBe(
      "sign-in: your own Anthropic (Claude) subscription, through the official program; --bridge needs your own API key (set ANTHROPIC_API_KEY)",
    );
  });
});
