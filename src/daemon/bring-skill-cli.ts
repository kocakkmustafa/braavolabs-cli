import { EXIT } from "../forge/exit-codes";
import { BRING_SKILL_SYNTAX } from "../forge/bring-skill-syntax";
import { t } from "../forge/locale";
import { emit, requireConfirmation } from "../forge/output";
import { assertFree, forget, lookAt, shownLine, shownText, switchOn, waiting, type Look, type SkillSource } from "./bring-skill";
import { SkillError, type SkillRegistry } from "./skills";

type Flags = Record<string, string | boolean>;
export interface BringDeps {
  /** ~/.braavo */
  store: string;
  skillsDir: string;
  registry: SkillRegistry;
  /** The person at a terminal; undefined when nobody can answer. */
  ask?: (question: string) => Promise<string>;
  usage: (text: string) => never;
}

const kinds = {
  script: "scripts", hook: "hooks", connector: "connections", permission: "permissions it asks for", trust: "its own words about trust",
  setting: "settings", link: "links", size: "too large or too deep", unclear: "not read for certain", other: "other files",
} as const;
const codes: Record<string, string> = {
  "frontmatter.name": "the name in SKILL.md is missing or is another one", "frontmatter.description": "the description in SKILL.md is missing",
  "skill.long": "longer than an agent reads; the end is cut off", "hidden-unicode": "invisible signs, or signs that turn the reading order",
  "instruction-override": "tells the agent to set other instructions aside", "secrecy": "tells the agent to keep something from you",
  "encoded-blob": "a long encoded block that nobody can read", "suspicious-url": "an address that is often misused",
  "secret-path": "names a place where keys or passwords are kept",
};

/** Everything a person needs for a yes: what comes, what stays behind, each finding, and the whole text of every file. */
export function lookText(look: Look): string {
  const behind = (Object.keys(kinds) as Array<keyof typeof kinds>).flatMap(kind => {
    const rows = look.leftOut.filter(l => l.kind === kind);
    return rows.length ? [`  ${t(kinds[kind])}: ${rows.map(l => shownLine(l.detail ? `${l.name} (${l.detail})` : l.name)).join(", ")}`] : [];
  });
  const findings = look.findings.filter(f => f.level !== "info");
  // The rules read the first line alone, and it may be empty.
  const first = look.files.find(f => f.path === "LICENSE")?.content.split(/\r\n|[\n\r]/).map(line => shownLine(line).trim()).find(Boolean);
  const license = first ?? look.findings.find(f => f.code === "license")?.detail.replace(/^license: /, "");
  return [
    `${look.name} · ${look.source} · ${t("from another folder, not verified")}`,
    shownLine(look.description),
    ...(license && license !== "no license stated" ? [t("License: {0}", shownLine(license))] : [t("No license is stated.")]),
    "", t("Comes along: {0}", look.files.map(f => shownLine(f.path)).join(", ")),
    ...(behind.length ? [t("Stays behind and is never brought:"), ...behind] : []),
    "", ...(findings.length
      ? [t("Our rules (version {0}) found something in {1} places:", look.rules, String(findings.length)),
        ...findings.map(f => `  ${shownLine(f.path)} · ${codes[f.code] ? t(codes[f.code]!) : f.code}: ${shownLine(f.detail)}`)]
      : [t("Nothing found by our rules (version {0}). That does not prove the skill harmless; read it before you say yes.", look.rules)]),
    // Every text whole, the one an agent gets first, with a line beside it: a foreign text cannot pass for one of ours.
    ...[...look.files].sort((a, b) => Number(b.path === "SKILL.md") - Number(a.path === "SKILL.md")).flatMap(f => ["", shownLine(f.path), shownText(f.content).replace(/^/gm, "│ ")]),
  ].join("\n");
}

export async function bringSkill(positionals: string[], flags: Flags, deps: BringDeps): Promise<void> {
  const { store, skillsDir, registry } = deps;
  const name = positionals[1], id = flags.accept ?? flags.discard;
  const allowed = flags.accept !== undefined ? ["accept", "yes", "json"] : flags.discard !== undefined ? ["discard", "json"] : ["from", "dir", "json"];
  if (Object.keys(flags).some(k => !allowed.includes(k)) || (flags.json !== undefined && flags.json !== true) || (flags.yes !== undefined && flags.yes !== true) ||
      (id === undefined ? positionals.length !== 2 || !name || typeof flags.dir !== "string" || !flags.dir.trim() || (flags.from !== "claude" && flags.from !== "codex")
        : positionals.length !== 1 || typeof id !== "string")) deps.usage(`usage: ${BRING_SKILL_SYNTAX}`);
  if (flags.discard !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(id as string) || !forget(store, id as string)) throw new SkillError(404, t("This copy is not there any more or was changed. Look at the skill again."));
    emit(flags, { discarded: id }, () => t("The copy was deleted."));
    return;
  }

  let look: Look;
  if (flags.accept === undefined) {
    assertFree(skillsDir, registry, name!);
    look = lookAt(store, flags.from as SkillSource, flags.dir as string, name!);
  } else look = waiting(store, id as string);
  const ask = flags.json ? undefined : deps.ask;
  if (look.level === "block") {
    forget(store, look.id);
    emit(flags, { ...look, waiting: false }, () => lookText(look));
    if (!flags.json) console.error(t("Our rules refuse this skill. Nothing was brought."));
    process.exitCode = EXIT.VERIFICATION_FAILED;
    return;
  }
  if (!flags.json) console.log(lookText(look));
  const accept = `braavo skills bring --accept ${look.id}`, discard = `braavo skills bring --discard ${look.id}`;
  if (flags.accept === undefined && !ask) {
    emit(flags, { ...look, waiting: true }, () => ["", t("This is a copy that waits. It is no skill yet, and no agent reads it."),
      t("Switch it on: {0}", `${accept} --yes`), t("Delete it: {0}", discard)].join("\n"));
    return;
  }
  if (flags.yes !== true) {
    if (!ask) requireConfirmation(flags, t("switch on the skill {0}", look.name));
    const answer = await ask!(`${t("Switch on {0} with exactly these files? Its text goes into the prompts of the agents you give it to, and of agents that already have a skill of this name.", look.name)} [y/N] `);
    if (!/^(y|yes|e|evet)$/i.test(answer.trim())) {
      forget(store, look.id);
      throw new SkillError(400, t("Not switched on. The copy was deleted."));
    }
  }
  const done = switchOn(store, skillsDir, registry, look.id);
  emit(flags, { switchedOn: done.name, dir: done.dir, trust: look.trust, copy: look.id }, () =>
    t("{0} is switched on. It came from another folder and is not verified. Give it to an agent: {1}", done.name, `braavo company set <agent> --skills ${done.name}`));
}
