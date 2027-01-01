import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

// German speaks to the person with "du". Every source file is read, so a new file of texts needs no line here.
const SRC = join(__dirname, "../..");
const filesIn = (folder: string): string[] => readdirSync(join(SRC, folder), { withFileTypes: true }).flatMap(entry => {
  const path = join(folder, entry.name);
  if (entry.isDirectory()) return entry.name === "__tests__" ? [] : filesIn(path);
  return /\.(ts|json)$/.test(entry.name) ? [path] : [];
});

/** These begin with "Sie" or "Ihr" and mean "it", "its" or "they", not the person. A new one is added here on purpose. */
const NOT_THE_PERSON = [
  "Sie deckt den Text von SKILL.md nicht ab.", "Sie bleiben unberührt", "Ihr Ergebnis ist nicht verifiziert",
  "Sie kann unvollständig oder falsch sein und Geld gekostet haben.", "Ihre Datei oder ihr Port ist nicht nutzbar.", "Ihr Ergebnis folgt hier.",
];
const FORMAL = /(?<![\p{L}\p{N}])(Sie|Ihr|Ihre[mnrs]?|Ihnen)(?![\p{L}\p{N}])/u;
// A written \n, \r or \t is a space here, else its letter would hide the word that follows it.
const formalIn = (source: string) => source.split("\n")
  .filter(line => FORMAL.test(NOT_THE_PERSON.reduce((rest, sentence) => rest.split(sentence).join(""), line).replace(/\\[nrt]/g, " ")));

it("no text says Sie to the person", () => {
  const sources = filesIn("").map(path => [path, readFileSync(join(SRC, path), "utf8")] as const);
  expect(sources.flatMap(([path, source]) => formalIn(source).map(line => `${path}: ${line.trim()}`))).toEqual([]);
  // The files were read, and the list names nothing that is gone.
  expect(NOT_THE_PERSON.filter(sentence => !sources.some(([, source]) => source.includes(sentence)))).toEqual([]);
});

it("knows the formal address when it stands there", () => {
  for (const line of ["Prüfe die Verbindung. Versuchen Sie es erneut.", "Ihre Antwort", "Die Regeln Ihres Teams", "Sie sind abgemeldet.", "die Ihnen zugeordneten",
    String.raw`Fertig.\nSie können weitermachen.`, String.raw`Fertig.\r\nIhr Lauf`, String.raw`Lauf:\tIhnen zugeordnet`])
    expect(formalIn(line), line).toEqual([line]);
  for (const line of ["Prüfe die Verbindung.", "ihre Antwort", "Sie bleiben unberührt; committe sie.", "Siehe oben", "się"]) expect(formalIn(line), line).toEqual([]);
});
