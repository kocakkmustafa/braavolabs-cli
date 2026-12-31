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

/** On the disk: the text of a link (null: it cannot be read), true for anything else, false when it is not there or cannot be looked at. */
function look(at: string, budget: PlaceBudget): string | boolean | null {
  const known = budget.seen.get(at);
  budget.work -= 1 + (at.length >> (known === undefined ? 5 : 8));
  if (known !== undefined) return known;
  let found: string | boolean | null = false;
  try {
    const stat = lstatSync(at, { throwIfNoEntry: false });
    found = stat?.isSymbolicLink() ? null : !!stat;
    if (found === null) found = readlinkSync(at);
  } catch { /* stays what it was */ }
  budget.seen.set(at, found);
  return found;
}

/**
 * Where a path really is, also one that does not exist yet (a new file): part by part from the top, each link followed where it stands,
 * the way the system does it. From the first part that is not there on, the rest is taken as written: a new file would be made there.
 * undefined: not known. It leads in a circle, is too long, or the budget is used up; whoever asks takes it for a place outside.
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
    if (found === false) return join(next, ...todo.reverse());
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

/** For a path that leads nowhere known the root of the disk stands: no folder of an employee holds it. */
export const realLocation = (p: string): string => realPlace(p) ?? parse(resolve(p)).root;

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
