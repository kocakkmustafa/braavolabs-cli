import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, join } from "node:path";

/**
 * KOD-02: the projects a message from the phone may start a coding job in. Written only by the terminal
 * commands of this computer, one file for each project, so two commands at once never undo each other.
 * Anything that is not exactly what those commands write counts as "not allowed".
 */
export interface PhoneProject {
  /** What the phone types. Never a path. */
  name: string;
  /** Real path of the folder a job is started for. */
  root: string;
  /** Most one job may spend. */
  capUsd: number;
  model?: string;
  /** Second model that reads every change first (`--review-model`). */
  reviewModel?: string;
}

export const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/i;
export const MODEL_CHOICE = /^[A-Za-z][A-Za-z0-9_]{0,39}\/[^\s]{1,200}$/;
export const validCap = (usd: unknown): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd > 0;

/** Names are the same in small and capital letters: a phone keyboard begins a word with a capital. */
const fileOf = (dir: string, name: string) => join(dir, `${name.toLowerCase()}.json`);

function read(file: string): PhoneProject | null {
  try {
    if (!lstatSync(file).isFile()) return null;
    const { version, name, root, capUsd, model, reviewModel } = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const choice = (value: unknown) => value === undefined || (typeof value === "string" && MODEL_CHOICE.test(value));
    if (version !== 1 || typeof name !== "string" || !PROJECT_NAME.test(name) || basename(file) !== `${name.toLowerCase()}.json` ||
        typeof root !== "string" || !isAbsolute(root) || !validCap(capUsd) || !choice(model) || !choice(reviewModel)) return null;
    return { name, root, capUsd, ...(model ? { model: model as string } : {}), ...(reviewModel ? { reviewModel: reviewModel as string } : {}) };
  } catch { return null; }
}

export function phoneProject(dir: string, name: string): PhoneProject | null {
  return PROJECT_NAME.test(name) ? read(fileOf(dir, name)) : null;
}

export function phoneProjects(dir: string): PhoneProject[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(file => file.endsWith(".json")).map(file => read(join(dir, file))).filter(p => p !== null)
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

export function savePhoneProject(dir: string, project: PhoneProject): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const draft = join(dir, `.${randomUUID()}.tmp`);
  const fd = openSync(draft, "wx", 0o600);
  try { writeSync(fd, JSON.stringify({ version: 1, ...project })); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(draft, fileOf(dir, project.name));
}

/** True when there was one. Also takes away a file that could not be read. */
export function removePhoneProject(dir: string, name: string): boolean {
  if (!PROJECT_NAME.test(name) || !lstatSync(fileOf(dir, name), { throwIfNoEntry: false })) return false;
  rmSync(fileOf(dir, name));
  return true;
}
