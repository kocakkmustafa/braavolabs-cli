import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import path, { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/** As many links as a system follows for one name, and a longer way than any it opens. */
const MAX_LINKS = 40;
const MAX_WAY = 8_192;
/** Windows takes both. */
const SEPARATORS = sep === "\\" ? /[\\/]/ : "/";

/** Names Windows gives to a device, in any folder and with any ending. */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i;
/** Windows opens something else than this name says: it drops dots and blanks at the end, reads what follows a colon as a stream of the file, and knows its devices. */
const readOtherwise = (part: string) => part !== "." && part !== ".." && (/[. :]$|:/.test(part) || DEVICE.test(part));
/** The ones of them that can lead somewhere else: another name before the end that is dropped, a folder by its stream (`x::$INDEX_ALLOCATION`), a device. */
const leadsAway = (part: string) => part !== "." && part !== ".." && (/[^ ][. ]+$|:\$/.test(part) || DEVICE.test(part));
/** The form of the short names Windows makes up (`PACKAG~1.JSO`). An ordinary name can look like that too: only the disk can tell. */
const SHORT = /~\d/;
/** On Windows: may this name be another one of a file whose name is not known here? */
export const mayMeanAnother = (part: string): boolean => readOtherwise(part) || SHORT.test(part);

/**
 * What looking for places may cost, and what was already seen on the disk. One request makes one and uses it for all its names: the
 * agent chooses the names and the folders, and the daemon waits meanwhile. A part of a way costs 1, and more the longer the way to it.
 */
export const placeBudget = (work = 200_000) => ({ work, seen: new Map<string, string | boolean | null>() });
export type PlaceBudget = ReturnType<typeof placeBudget>;

/** On the disk: the text of a link, true for anything else, false when it is not there, null when that cannot be told (a way too long, no right to look). */
function look(at: string, budget: PlaceBudget): string | boolean | null {
  const known = budget.seen.get(at);
  budget.work -= 1 + (at.length >> (known === undefined ? 5 : 8));
  if (known !== undefined) return known;
  let found: string | boolean | null;
  try { found = !lstatSync(at).isSymbolicLink() || readlinkSync(at); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "";
    // Every system takes a way of 1,023 bytes: too long is then the name itself, and nothing can have such a name.
    found = ["ENOENT", "ENOTDIR"].includes(code) || (code === "ENAMETOOLONG" && Buffer.byteLength(at) < 1_024) ? false : null;
  }
  budget.seen.set(at, found);
  return found;
}

/**
 * Where a path really is, also one that does not exist yet (a new file): part by part from the top, each link followed where it stands,
 * the way the system does it. From the first part that is not there on, the rest is taken as written: a new file would be made there.
 * undefined: not known. It leads in a circle, is too long, cannot be looked at, is a name that Windows reads otherwise, or the budget is used up. Such a place is in no folder, and no yes is for it.
 */
export function realPlace(p: string, budget = placeBudget()): string | undefined {
  return walk(resolve(p), budget);
}

/**
 * The way of an absolute path as it is written. A name that goes up from a folder that is not there yet goes on as if that folder were made,
 * because a program may make it first. The text of a link that goes up from what is not there leads nowhere known.
 */
function walk(path: string, budget: PlaceBudget): string | undefined {
  let at = parse(path).root, links = 0, length = path.length;
  if (length > MAX_WAY) return undefined;
  const todo = path.slice(at.length).split(SEPARATORS).reverse(); // the next part is the last one
  if (sep === "\\" && todo.some(leadsAway)) return undefined;
  let own = todo.length; // so many of them come from the name, the ones behind them from links
  while (todo.length) {
    const part = todo.pop()!;
    own = Math.min(own, todo.length);
    length -= part.length + 1;
    if (part === "" || part === ".") continue;
    if (part === "..") { at = resolve(at, ".."); continue; }
    const next = at.endsWith(sep) ? at + part : at + sep + part; // each part is plain: nothing to normalize
    if (budget.work <= 0) return undefined;
    const found = look(next, budget);
    if (found === false && !todo.includes("..")) return join(next, ...todo.reverse());
    if (found === false && todo.includes("..", own)) return undefined;
    if (found === false || found === true) { at = next; continue; }
    if (found === null) return undefined;
    length += found.length + 1;
    if (++links > MAX_LINKS || at.length + length > MAX_WAY) return undefined;
    if (isAbsolute(found)) at = parse(resolve(at, found)).root;
    const parts = (isAbsolute(found) ? found.slice(parse(found).root.length) : found).split(SEPARATORS);
    budget.work -= parts.length;
    if (sep === "\\" && parts.some(leadsAway)) return undefined;
    for (let i = parts.length - 1; i >= 0; i--) todo.push(parts[i]!);
  }
  return at;
}

/** The name as it was given, from the top on, with every `..` still in it. On Windows a name can leave out the drive, or name only that (`C:x`). */
export function asWritten(workdir: string, p: string): string {
  const from = isAbsolute(workdir) ? workdir : resolve(workdir), { root } = parse(p);
  if (!root) return `${from}${sep}${p}`;
  if (sep === "/") return p;
  return isAbsolute(p) ? `${parse(resolve(from, root)).root}${p.slice(root.length)}` : `${resolve(from, root)}${sep}${p.slice(root.length)}`;
}

/** Does the name go up (`..`) somewhere? */
const goesUp = (p: string) => p.split(SEPARATORS).includes("..");

/** The folder a program really is in when it is started in this one: the system goes there by the folder as it is written, Windows by the tidied name. undefined: not known. */
export function startsIn(workdir: string, budget = placeBudget()): string | undefined {
  return sep === "/" ? walk(asWritten(workdir, "."), budget) : realPlace(workdir, budget);
}

/**
 * Where a name leads that was given for the working folder, from where the program started there really is. Behind a link `..` has two meanings: the system goes up from where the link leads,
 * a program that tidies the name first goes up from the link. Which one the agent's program does is not known, so both places count.
 * On Windows the system itself tidies first, but programs that go part by part are there too, such as the shell that comes with Git.
 * undefined: one of them is not known.
 */
export function leadsTo(workdir: string, p: string, budget = placeBudget()): string[] | undefined {
  const from = startsIn(workdir, budget);
  if (from === undefined) return undefined;
  const tidied = realPlace(resolve(from, p), budget);
  if (tidied === undefined) return undefined;
  if (!goesUp(p)) return [tidied];
  const written = walk(asWritten(from, p), budget);
  if (written === undefined) return undefined;
  return written === tidied ? [tidied] : [tidied, written];
}

/** Inside the working folder after symlinks are followed (a link inside pointing outside is outside, and so is a place that is not known). */
export function insideFolder(workdir: string, p: string, budget = placeBudget()): boolean {
  const root = startsIn(workdir, budget), places = leadsTo(workdir, p, budget);
  return root !== undefined && places !== undefined && places.every(at => within(root, at));
}

/**
 * Could two absolute folders be the same one, or one lie in the other? The folder this program runs in plays no part. To keep two employees apart, so the other way round than `insideFolder`:
 * one shared place is enough, and a place that is not known may be shared. One folder can have several names (other capitals, a short name, a letter
 * given to a folder or a share), so the system's own names are compared too. A share has as many names as its computer: two of them may be one.
 */
export function mayShareFolder(a: string, b: string): boolean {
  const one = leadsTo(parse(a).root, a), two = leadsTo(parse(b).root, b);
  if (!one || !two || (sep === "\\" && [a, b].some(p => p.slice(parse(p).root.length).split(SEPARATORS).some(readOtherwise)))) return true;
  const touch = (x: string, y: string) => within(x, y) || within(y, x);
  if (one.some(x => two.some(y => touch(x, y)))) return true;
  try {
    const finals = two.map(finalName);
    if (sep === "\\" && [...one, ...two].some(shortButMissing)) return true;
    const share = (x: string) => x.startsWith("\\\\");
    return one.map(finalName).some(x => finals.some(y => touch(x, y) ||
      (sep === "\\" && (share(x) || share(y)) && parse(x).root.toLowerCase() !== parse(y).root.toLowerCase())));
  } catch { return true; }
}

/** Is there a part that looks like a short name and is not there (yet)? What it will mean cannot be told. */
function shortButMissing(p: string): boolean {
  const { root } = parse(p), parts = p.slice(root.length).split(SEPARATORS);
  return parts.some((part, i) => SHORT.test(part) && !existsSync(join(root, ...parts.slice(0, i + 1))));
}

/**
 * Is a name below this folder the one under which the system keeps the file, apart from capitals? For a file that is not there yet: could it be
 * made under exactly this name? Windows opens one file by several names, and the rules for names hold only for its own. What cannot be told is a no.
 * Elsewhere a name is what it says.
 */
export function isOwnName(root: string, rel: string): boolean {
  if (sep !== "\\") return true;
  const at = join(root, rel);
  if (rel.split(SEPARATORS).some(readOtherwise)) return false;
  try { return !shortButMissing(at) && finalName(at).toLowerCase() === join(finalName(root), rel).toLowerCase(); } catch { return false; }
}

/** The system's one name for a place, or for the nearest folder above it that is there. To compare two places, not to show or keep one. */
export function finalName(p: string): string {
  const up = resolve(p, "..");
  try { return realpathSync.native(p); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT" || up === p) throw e; }
  return join(finalName(up), relative(up, p));
}

/**
 * Does the second place lie outside the first one? On Windows there is no way from one drive to another:
 * `relative` then answers with the whole second path. One folder can have several names (other capitals, a short name, a letter given to
 * a folder), so this must hold for the names as they are and for the system's own names. The last two are there for the tests.
 */
export function outside(first: string, second: string, system: Pick<path.PlatformPath, "relative" | "isAbsolute" | "sep"> = path, final = finalName): boolean {
  const apart = (a: string, b: string) => {
    const way = system.relative(a, b);
    return way === ".." || way.startsWith(".." + system.sep) || system.isAbsolute(way);
  };
  return apart(first, second) && apart(final(first), final(second));
}

/** Is the second real place in the first one? */
export function within(root: string, at: string): boolean {
  const r = relative(root, at);
  return r === "" || (!/^\.\.([/\\]|$)/.test(r) && !isAbsolute(r));
}

/**
 * Where an existing path really is, for every other part of the program: the system's own answer, or its error (not there, a circle).
 * Node's plain `realpathSync` puts a link together by its letters: behind a link `..` leads it elsewhere, and on some links it never ends.
 * The name itself is tidied first, as the commands do with a folder that was typed: `undo` must find the folder the session was started in.
 * The names stay as they were given where the system says that it is the same place: a Mac answers with the stored capitals,
 * and saved sessions and the checks "is there a link on the way" compare names. `system` is there for the tests.
 */
export function realPath(p: string, system: (p: string) => string = realpathSync.native): string {
  const at = resolve(p), real = system(at);
  if (real === at) return real;
  const kept = realPlace(at);
  return kept !== undefined && system(kept) === real ? kept : real;
}
