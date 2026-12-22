import { chmodSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CONFIG_DIR } from "../forge/config";
import { t } from "../forge/locale";

/**
 * MAL-10: the own home of a codex started by Braavolabs. With the forced API login codex deletes a saved ChatGPT login
 * it finds in its home, so that home must really be Braavolabs' own folder: a link to `~/.codex` would lead the
 * deletion to the person's login after all. Nothing here opens, reads or changes a login file; only names, links and
 * places are looked at.
 */
export const CODEX_OWN_HOME = join(CONFIG_DIR, "codex-home");
/** Where codex itself keeps the key its interactive screen asked for. Only named to the person; never opened or deleted. */
export const CODEX_KEPT_KEY = join(CODEX_OWN_HOME, "auth.json");

type Env = Readonly<Record<string, string | undefined>>;

/** The variables of the child: its home, and a mark that this home is ours (for a `braavo` started inside that session). */
export const codexHomeEnv = (home: string) => ({ CODEX_HOME: home, BRAAVO_CODEX_HOME: home });

/** The person's own codex homes: `~/.codex` and the folder their `CODEX_HOME` names (unless Braavolabs set it). */
export function personCodexHomes(env: Env = process.env, home: string = homedir()): string[] {
  const named = env.CODEX_HOME?.trim() && env.CODEX_HOME !== env.BRAAVO_CODEX_HOME ? [env.CODEX_HOME] : [];
  return [join(home, ".codex"), ...named];
}

/** The real path; for a path that does not exist yet, the real path of its parent plus its name. */
function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    try {
      return join(realpathSync.native(dirname(p)), basename(p));
    } catch {
      return p;
    }
  }
}

/** The same folder on disk, whatever its spelling: device and inode, else the name without regard to case. */
function samePlace(a: string, b: string): boolean {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    if (x.ino !== 0n && x.dev === y.dev && x.ino === y.ino) return true;
  } catch {
    /* one of them does not exist: compare the names */
  }
  return a.toLowerCase() === b.toLowerCase();
}

/** True when `inner` is `outer` or lies in it, after links are resolved. */
function liesIn(inner: string, outer: string): boolean {
  const target = realPath(outer);
  for (let p = realPath(inner); ; p = dirname(p)) {
    if (samePlace(p, target)) return true;
    if (dirname(p) === p) return false;
  }
}

/** Why this folder may not be codex's home (a sentence for the person), or undefined when it may. Changes nothing. */
export function codexHomeProblem(own: string, person: readonly string[]): string | undefined {
  try {
    const dir = lstatSync(own, { throwIfNoEntry: false });
    if (dir && !dir.isDirectory())
      return t(
        "codex is not started: the settings folder {0} is a link or not a folder. Remove it; Braavolabs then makes a new one.",
        own,
      );
    if (person.some((p) => liesIn(own, p) || liesIn(p, own)))
      return t(
        "codex is not started: the settings folder {0} is the same place as your own codex folder, and your saved login could be deleted there.",
        own,
      );
    const auth = join(own, "auth.json");
    const file = lstatSync(auth, { throwIfNoEntry: false });
    // a second name (hard link) of the person's file is the same file
    if (file && (!file.isFile() || file.nlink > 1))
      return t("codex is not started: the login file {0} is a link to another file. Remove it.", auth);
  } catch (e) {
    return unusable(own, e);
  }
  return undefined;
}

const unusable = (own: string, e: unknown) =>
  t(
    "codex is not started: the settings folder {0} cannot be checked or created ({1}).",
    own,
    (e as NodeJS.ErrnoException)?.code ?? "error",
  );

/** Check, create with private rights, check again. The returned REAL path is what codex gets as its home. */
export function prepareCodexHome(
  own: string,
  person: readonly string[],
): { home: string; problem?: undefined } | { problem: string } {
  const before = codexHomeProblem(own, person);
  if (before) return { problem: before };
  try {
    mkdirSync(own, { recursive: true, mode: 0o700 });
    const after = codexHomeProblem(own, person);
    if (after) return { problem: after };
    chmodSync(own, 0o700);
    return { home: realpathSync.native(own) };
  } catch (e) {
    return { problem: unusable(own, e) };
  }
}
