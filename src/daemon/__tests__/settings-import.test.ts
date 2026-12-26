import { afterEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importSettings, loadPreset, savePreset } from "../settings-import";

const roots: string[] = [];
function fixture(file: string, content: string) {
  const root = mkdtempSync(join(tmpdir(), "braavo-import-"));
  roots.push(root);
  writeFileSync(join(root, file), content);
  return root;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true }); });

it.each([
  ["claude", "settings.json", '{"model":"claude-sonnet-5-5","effortLevel":"medium","env":{"key":"private"},"hooks":["private"]}', "ANTHROPIC/claude-sonnet-5-5", "medium"],
  ["codex", "config.toml", 'model = "gpt-5.4" # chosen\nmodel_reasoning_effort = "high"\n[auth]\nkey="private"', "OPENAI/gpt-5.4", "high"],
  ["cursor", "cli-config.json", '{"selectedModel":{"modelId":"claude-opus-5-5","parameters":[{"id":"reasoning_effort","value":"low"}]},"token":"private"}', "ANTHROPIC/claude-opus-5-5", "low"],
  ["opencode", "opencode.json", '{"model":"groq/openai/gpt-oss-120b","provider":{"key":"private"}}', "GROQ/openai/gpt-oss-120b", undefined],
])("imports %s using a closed set of values", (source, file, content, model, effort) => {
  const root = fixture(file, content);
  const preset = importSettings(root, source)!;
  expect(preset).toEqual({ model, effort });
  const id = savePreset(root, preset);
  expect(savePreset(root, preset)).toBe(id);
  expect(loadPreset(root, id)).toEqual(preset);
  const saved = join(root, "presets", id + ".json");
  expect(readFileSync(saved, "utf8")).not.toContain("private");
  writeFileSync(saved, '{"model":"ANTHROPIC/claude-opus-5-5","effort":"high"}');
  expect(loadPreset(root, id)).toBeUndefined();
  expect(() => savePreset(root, preset)).toThrow();
  expect(readFileSync(join(root, file), "utf8")).toBe(content);
});

it.each([
  ["claude", "settings.json", '{"model":"private","effortLevel":"high"}'],
  ["claude", "settings.json", '{"model":"claude-opus-5-5","effortLevel":"private"}'],
  ["cursor", "cli-config.json", '{"selectedModel":{"modelId":"private"}}'],
  ["codex", "config.toml", '[profile]\nmodel="gpt-5.4"'],
  ["codex", "config.toml", 'x="""\nmodel="gpt-5.4"\n"""'],
  ["codex", "config.toml", 'model="gpt-5.4"\nmodel="private"'],
  ["opencode", "opencode.json", '{"model":"custom/claude-sonnet-5-5"}'],
  ["opencode", "opencode.json", '{"model":"anthropic/claude-sonnet-5-5","key":'],
])("rejects ambiguous or unsupported %s inputs", (source, file, content) => {
  expect(importSettings(fixture(file, content), source)).toBeUndefined();
});

it("rejects linked storage and invalid identifiers", () => {
  const root = fixture("settings.json", '{"model":"claude-opus-5-5"}');
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(root, "presets"), "junction");
  expect(() => savePreset(root, importSettings(root, "claude")!)).toThrow();
  expect(loadPreset(root, "../settings")).toBeUndefined();
});

it.each(["OPENAI/gpt-5.3-codex", "OPENAI/gpt-5"])("still opens a preset saved with %s, which is not offered any more", (model) => {
  const root = fixture("config.toml", `model = "${model.slice(7)}"`);
  const text = JSON.stringify({ model, effort: "high" });
  const id = createHash("sha256").update(text).digest("hex").slice(0, 32);
  mkdirSync(join(root, "presets"));
  writeFileSync(join(root, "presets", id + ".json"), text);
  expect(loadPreset(root, id)).toEqual({ model, effort: "high" });
  expect(importSettings(root, "codex")).toBeUndefined();
  expect(() => savePreset(root, { model })).toThrow();
});
