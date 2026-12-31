import { lstatSync, readlinkSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/** As many links as a system follows for one name, and a longer way than any it opens. */
const MAX_LINKS = 40;
const MAX_WAY = 8_192;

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
 * undefined: not known. It leads in a circle, is too long, cannot be looked at, or the budget is used up. Such a place is in no folder, and no yes is for it.
 */
export function realPlace(p: string, budget = placeBudget()): string | undefined {
  const path = resolve(p);
  let at = parse(path).root, links = 0, length = path.length;
  if (length > MAX_WAY) return undefined;
  const todo = path.slice(at.length).split(sep).reverse(); // the next part is the last one
  while (todo.length) {
    const part = todo.pop()!;
    length -= part.length + 1;
    if (part === "" || part === ".") continue;
    if (part === "..") { at = resolve(at, ".."); continue; }
    const next = at.endsWith(sep) ? at + part : at + sep + part; // each part is plain: nothing to normalize
    if (budget.work <= 0) return undefined;
    const found = look(next, budget);
    if (found === false) return todo.includes("..") ? undefined : join(next, ...todo.reverse()); // nothing leads up from what is not there
    if (found === true) { at = next; continue; }
    if (found === null) return undefined;
    length += found.length + 1;
    if (++links > MAX_LINKS || at.length + length > MAX_WAY) return undefined;
    if (isAbsolute(found)) at = parse(resolve(at, found)).root;
    const parts = (isAbsolute(found) ? found.slice(parse(found).root.length) : found).split(sep === "\\" ? /[\\/]/ : "/");
    budget.work -= parts.length;
    for (let i = parts.length - 1; i >= 0; i--) todo.push(parts[i]!);
  }
  return at;
}

/** Inside the working folder after symlinks are followed (a link inside pointing outside is outside, and so is a place that is not known). */
export function insideFolder(workdir: string, p: string, budget = placeBudget()): boolean {
  const root = realPlace(workdir, budget), at = realPlace(resolve(workdir, p), budget);
  return root !== undefined && at !== undefined && within(root, at);
}

/** The same for two real places. */
export function within(root: string, at: string): boolean {
  const r = relative(root, at);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}
