import { type Dirent, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** More entries than this are not looked at: the search is asked then, because a link could be among the rest. */
const MAX_ENTRIES = 20_000;
class TooMany extends Error {}

const missing = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");

/** `*` and `{a,b}` of one part of a pattern, without regard to case (many disks do not have any). */
function matcher(part: string): RegExp {
  const source = part.replace(/[.*{},]|[^.*{},]+/g, (piece) =>
    piece === "*"
      ? ".*"
      : piece === "{"
        ? "(?:"
        : piece === "}"
          ? ")"
          : piece === ","
            ? "|"
            : piece === "."
              ? "\\."
              : piece.replace(/[^\w-]/g, "\\$&"),
  );
  return new RegExp(`^${source}$`, "i");
}

/**
 * ENT-11: could this search pattern reach something outside the folder through a link inside it? The part before the
 * first wildcard is resolved, and every name a wildcard or a brace can stand for is looked at on the disk. `**` goes
 * through every folder, also through links that stay inside, since tools differ there. Only for the plain patterns of
 * acp.ts (names, `*`, `{a,b}`); a text without a slash that is not one of them cannot go through a folder.
 * What cannot be read, or is too much to look at, counts as leaving.
 */
export function searchLeaves(workdir: string, bases: string[], pattern: string, max = MAX_ENTRIES): boolean {
  const parts = pattern.split("/").filter((part) => part !== "" && part !== ".");
  let root: string;
  try {
    root = realpathSync(workdir);
  } catch {
    return true;
  }
  const inside = (real: string) => {
    const r = relative(root, real);
    return r === "" || (!/^\.\.([/\\]|$)/.test(r) && !isAbsolute(r));
  };
  const seen = new Set<string>();
  let left = max;

  /** Does the walk leave from the real folder or file `at` with the parts from `i` on? */
  function walk(at: string, i: number): boolean {
    if (!inside(at)) return true;
    if (i >= parts.length) return false;
    const key = `${i}:${at}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const part = parts[i]!;
    if (!/[*{]/.test(part)) return follow(join(at, part), i + 1);
    const any = /^\*{2,}$/.test(part);
    const fits = any ? undefined : matcher(part);
    if (any && walk(at, i + 1)) return true;
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (e) {
      if (missing(e)) return false;
      throw e;
    }
    left -= entries.length;
    if (left < 0) throw new TooMany();
    const next = any ? i : i + 1;
    return entries.some((entry) => {
      if (fits && !fits.test(entry.name)) return false;
      const path = join(at, entry.name);
      return entry.isSymbolicLink() ? follow(path, next) : entry.isDirectory() && walk(path, next);
    });
  }
  /** A name that may be a link: go on where it really is. */
  function follow(path: string, i: number): boolean {
    let real: string;
    try {
      real = realpathSync(path);
    } catch (e) {
      if (missing(e)) return false;
      throw e;
    }
    return walk(real, i);
  }

  try {
    return bases.some((base) => follow(resolve(workdir, base), 0));
  } catch {
    return true;
  }
}

/** Is there a file or folder with exactly this name? A place with a wildcard in it that is not there may be a pattern. */
export function isThere(workdir: string, place: string): boolean {
  try {
    statSync(resolve(workdir, place));
    return true;
  } catch {
    return false;
  }
}
