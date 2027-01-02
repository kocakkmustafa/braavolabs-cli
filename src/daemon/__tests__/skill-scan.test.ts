import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCAN_RULES, scanSkill, type Finding, type SkillFile } from "../skill-scan";

const text = readFileSync(join(__dirname, "fixtures", "skill-scan-examples.json"), "utf8").replace(/\r\n/g, "\n");
const { rules, examples } = JSON.parse(text) as { rules: string; examples: Array<{ what: string; name: string; files: SkillFile[]; findings: Finding[] }> };

// The findings in the file are the registry's own answers. The file is the same on both sides.
it("holds the examples both sides are tested against", () => {
  expect(createHash("sha256").update(text).digest("hex")).toBe("c4ba273f974a04e0c7455a9fddc2f9f33a0dd298603d057a8d7ce38e78ae781c");
  expect(rules).toBe(SCAN_RULES);
  expect(new Set(examples.flatMap(e => e.findings.map(f => f.code))).size).toBe(12);
});
it.each(examples.map(e => [e.what, e] as const))("finds what the registry finds: %s", (_what, { name, files, findings }) => {
  expect(scanSkill(files, name)).toEqual(findings);
});
