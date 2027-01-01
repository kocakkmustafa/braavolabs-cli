import { type Dirent, lstatSync, readdirSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { asWritten, placeBudget, leadsTo, realPlace, startsIn, within } from "./real-place";

/**
 * What one request may cost, all its patterns and places together: names read, steps taken, and time. Past it the search
 * is asked, because a link could be among the rest. The agent chooses the patterns, and the daemon waits meanwhile.
 * `places` pays for following links, the same budget as for the other places of the request.
 */
export const searchBudget = (left = 20_000, ms = 500, places = placeBudget()) => ({ left, until: performance.now() + ms, places });
const MAX_SPELLINGS = 64;
const MAX_PATTERN = 1_000;
class TooMany extends Error {}

const missing = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

/** What one part of a pattern can stand for, its braces written out, and the part as it is: a tool may take a brace for a plain letter. */
function spellings(part: string): string[] {
  let out = [""];
  for (const piece of part.match(/\{[^}]*\}|[^{]+|\{/g) ?? []) {
    const choices = /^\{.*\}$/.test(piece) ? piece.slice(1, -1).split(",") : [piece];
    if (out.length * choices.length > MAX_SPELLINGS) throw new TooMany();
    out = out.flatMap((start) => choices.map((choice) => start + choice));
  }
  return [...out, part].map((s) => s.replace(/\*+/g, "*").toLowerCase());
}

/** Does the name fit, with `*` for any letters? Never goes back further than the last `*`, so no pattern makes it slow. */
function fitsName(name: string, pattern: string): boolean {
  let n = 0;
  let p = 0;
  let star = -1;
  let from = 0;
  while (n < name.length) {
    if (pattern[p] === "*") {
      star = p++;
      from = n;
    } else if (pattern[p] === name[n]) {
      p++;
      n++;
    } else if (star >= 0) {
      p = star + 1;
      n = ++from;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/**
 * ENT-11: could this search pattern reach something outside the folder through a link inside it? The part before the
 * first wildcard is resolved, and every name a wildcard or a brace can stand for is looked at on the disk. `**` goes
 * through every folder, also through links that stay inside, since tools differ there. Only for the plain patterns of
 * acp.ts (names, `*`, `{a,b}`); a text without a slash that is not one of them cannot go through a folder.
 * What cannot be read, or is too much to look at, counts as leaving.
 */
export function searchLeaves(workdir: string, bases: string[], pattern: string, budget = searchBudget()): boolean {
  if (pattern.length > MAX_PATTERN) return true;
  const spend = (cost: number) => {
    budget.left -= cost;
    if (budget.left < 0 || performance.now() > budget.until) throw new TooMany();
  };
  const parts = pattern.split("/").filter((part) => part !== "" && part !== ".");
  /** What each part can stand for, written out once. */
  const known = new Map<number, string[]>();
  const spelled = (i: number) => known.get(i) ?? (known.set(i, spellings(parts[i] ?? "")).get(i) as string[]);
  const root = startsIn(workdir, budget.places) ?? "";
  if (!root || !isThere(root, ".")) return true;
  const seen = new Set<string>();

  /** Does the walk leave from the real folder or file `at` with the parts from `i` on? */
  function walk(at: string, i: number): boolean {
    spend(1); // Every step counts, also one that finds an empty folder or a file.
    if (!within(root, at)) return true;
    if (i >= parts.length) return false;
    const key = `${i}:${at}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const part = parts[i]!;
    if (!/[*{]/.test(part)) return follow(realPlace(join(at, part), budget.places), i + 1);
    const any = /^\*{2,}$/.test(part);
    const fits = any ? undefined : spelled(i);
    if (any && walk(at, i + 1)) return true;
    if (any && /^\*{2,}$/.test(parts[i + 1] ?? "")) return false; // The next `**` goes through the same folders.
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (e) {
      if (missing(e)) return false;
      throw e;
    }
    spend(entries.length);
    const next = any ? i : i + 1;
    return entries.some((entry) => {
      if (performance.now() > budget.until) throw new TooMany();
      const name = entry.name.toLowerCase();
      if (fits && !fits.some((one) => fitsName(name, one))) return false;
      const path = join(at, entry.name);
      return entry.isSymbolicLink() ? follow(realPlace(path, budget.places), next) : entry.isDirectory() && walk(path, next);
    });
  }
  /** Go on where a name really is. What is not there holds nothing; a place that is not known counts as leaving. */
  function follow(real: string | undefined, i: number): boolean {
    spend(1);
    if (real === undefined) return true;
    try {
      lstatSync(real);
    } catch (e) {
      if (missing(e)) return false;
      throw e;
    }
    return walk(real, i);
  }

  try {
    return bases.some((base) => {
      const places = leadsTo(workdir, base, budget.places);
      return !places || places.some((real) => follow(real, 0));
    });
  } catch {
    return true;
  }
}

/** Is there a file or folder with exactly this name? A place with a wildcard in it that is not there may be a pattern. */
export function isThere(workdir: string, place: string): boolean {
  try {
    const whole = asWritten(workdir, place);
    statSync(whole); // a tool that writes a pattern out does it before it goes up with `..`
    // Windows drops what stands before a `..` without a look, so there each way up to one is looked at by itself.
    if (sep === "\\") {
      const parts = whole.split(/[\\/]/);
      for (const [i, part] of parts.entries()) if (part === "..") statSync(parts.slice(0, i).join(sep) + sep);
    }
    return true;
  } catch {
    return false;
  }
}
