import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { realPath } from "./real-place";
import { projectText } from "./project-formats";

export interface Preset { model: string; effort?: string }

// Only constants cross the import boundary. In particular, paths, environment,
// hooks, permissions, endpoints and arbitrary model identifiers cannot cross.
const models = [
  "ANTHROPIC/claude-sonnet-5-5", "ANTHROPIC/claude-opus-5-5", "ANTHROPIC/claude-haiku-5-5",
  "ANTHROPIC/claude-opus-4-6", "ANTHROPIC/claude-sonnet-4-6",
  "OPENAI/gpt-6-sol", "OPENAI/gpt-6-luna", "OPENAI/gpt-5.4", "OPENAI/gpt-5.2",
  "GROQ/openai/gpt-oss-120b", "GROQ/openai/gpt-oss-20b", "CEREBRAS/gpt-oss-120b",
];
// Not imported any more, but a preset saved before keeps the model the person chose:
// the provider alone knows its last day (core/retired-models.ts).
const savedBefore = ["OPENAI/gpt-5.3-codex", "OPENAI/gpt-5"];
function normalize(model: string | undefined, effort: unknown, accepted: readonly string[] = models): Preset | undefined {
  if (!model || !accepted.includes(model)) return;
  if (effort === undefined) return { model };
  if (effort === "low" || effort === "medium" || effort === "high") return { model, effort };
}

// A deliberately narrow TOML subset: scalar top-level assignments only.
// Never interpret profile, table or multiline content as a global preference.
function codex(text: string) {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    if (/^\s*(#|$)/.test(line)) continue;
    const m = /^\s*([\w-]+)\s*=\s*(?:"([^"\\]*)"|'([^']*)'|(true|false|\d+))\s*(?:#.*)?$/.exec(line);
    if (!m || values.has(m[1])) return;
    values.set(m[1], m[2] ?? m[3] ?? m[4]);
  }
  if (values.has("model_provider") && values.get("model_provider") !== "openai") return;
  const model = models.find(v => v.startsWith("OPENAI/") && v.slice(7) === values.get("model"));
  return normalize(model, values.get("model_reasoning_effort"));
}

export function importSettings(directory: string, source: string): Preset | undefined {
  const file = new Map([["claude", "settings.json"], ["codex", "config.toml"],
    ["cursor", "cli-config.json"], ["opencode", "opencode.json"]]).get(source);
  if (!file) return;
  try {
    const text = projectText(realPath(directory), [], file);
    if (!text) return;
    if (source === "codex") return codex(text);
    const raw = JSON.parse(text);
    if (source === "claude") {
      return normalize(models.find(v => v.startsWith("ANTHROPIC/") && v.slice(10) === raw.model), raw.effortLevel);
    }
    if (source === "opencode") {
      return normalize(models.find(v => v.toLowerCase() === raw.model), undefined);
    }
    const { modelId, parameters = [] } = raw.selectedModel;
    if (!Array.isArray(parameters)) return;
    const effort = parameters.filter(p => p.id === "reasoning_effort");
    if (effort.length > 1) return;
    return normalize(models.find(v => /^(ANTHROPIC|OPENAI)\//.test(v) && v.split("/")[1] === modelId), effort[0]?.value);
  } catch { return; }
}

function identity(preset: Preset) {
  return createHash("sha256").update(JSON.stringify(preset)).digest("hex").slice(0, 32);
}

export function loadPreset(root: string, id: string): Preset | undefined {
  if (!/^[a-f0-9]{32}$/.test(id)) return;
  try {
    if (!lstatSync(root).isDirectory()) return;
    const text = projectText(realPath(root), ["presets"], id + ".json");
    if (!text) return;
    const raw = JSON.parse(text);
    const preset = normalize(raw.model, raw.effort, [...models, ...savedBefore]);
    if (preset && identity(preset) === id && text === JSON.stringify(preset)) return preset;
  } catch { return; }
}

export function savePreset(root: string, input: Preset): string {
  const preset = normalize(input.model, input.effort);
  if (!preset) throw new Error("invalid preset");
  const id = identity(preset);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error("invalid settings directory");
  const dir = join(realPath(root), "presets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid preset directory");
  if (!loadPreset(root, id)) {
    writeFileSync(join(dir, id + ".json"), JSON.stringify(preset), { flag: "wx", mode: 0o600 });
  }
  return id;
}
