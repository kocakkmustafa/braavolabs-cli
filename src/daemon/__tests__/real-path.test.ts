import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { sandboxArgv, undoSession, type FileChange } from "../coder";
import { realPath } from "../real-place";
import { turnJournal } from "../turn-rewind";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "real-path-"))); dirs.push(dir); return dir; };

/** Lets a plain node child load the repo's extensionless TypeScript imports. */
const RESOLVE = "data:text/javascript," + encodeURIComponent(`import { registerHooks } from "node:module";
registerHooks({ resolve: (s, c, next) => { try { return next(s, c); } catch (e) { if (s.startsWith(".")) return next(s + ".ts", c); throw e; } } });`);

/** In its own process with a time limit: what never ends is stopped here and does not hold the whole suite. */
async function child(module: string, names: string, body: string, ...args: string[]): Promise<unknown> {
  const script = `import { ${names} } from ${JSON.stringify(join(__dirname, "..", module))};
    const args = process.argv.slice(1); const said = f => { try { return f(); } catch (e) { return "refused: " + (e.code ?? e.message); } };
    console.log(JSON.stringify((${body})()));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", RESOLVE, "--input-type=module-typescript", "-e", script, ...args], { timeout: 15_000, killSignal: "SIGKILL" });
  return JSON.parse(stdout);
}

/**
 * work/s leads into other/deep, and work/p is written "s/../p": the system finds other/p there.
 * By its letters the same text means work/p, the link itself.
 */
function pointsToItsOwnName() {
  const base = temp(), work = join(base, "work"), other = join(base, "other");
  mkdirSync(work);
  mkdirSync(join(other, "deep"), { recursive: true });
  mkdirSync(join(other, "p", "in"), { recursive: true });
  writeFileSync(join(other, "p", "note.txt"), "text");
  symlinkSync(join(other, "deep"), join(work, "s"));
  symlinkSync("s/../p", join(work, "p"));
  return { work, other };
}

// How Unix goes through links: `..` behind a link goes up from where the link leads. Windows tidies the name first; its rules are in windows-places.test.ts.
describe.skipIf(process.platform === "win32")("the real place of a path", () => {
  it("is found for a link that has its own name behind another link", async () => {
    const { work, other } = pointsToItsOwnName();
    expect(await child("real-place.ts", "realPath", "() => args.map(p => said(() => realPath(p)))", join(work, "p"), join(work, "p/note.txt")))
      .toEqual([join(other, "p"), join(other, "p/note.txt")]);
  }, 20_000);

  it("a file behind such a link is refused by the turn's rewind, and the same file by its real name is read", async () => {
    const { work, other } = pointsToItsOwnName();
    expect(await child("turn-rewind.ts", "currentText, rootIdentity", "() => [said(() => currentText(args[0])), said(() => rootIdentity(args[1])), said(() => currentText(args[2])), said(() => currentText(args[3]))]",
      join(work, "p/note.txt"), join(work, "p/in"), join(other, "p/note.txt"), join(work, "p/new.txt"))) // new.txt is not there yet
      .toEqual([expect.stringMatching(/^refused: File or checkpoint changed/), expect.stringMatching(/^refused: File or checkpoint changed/), "text", expect.stringMatching(/^refused: File or checkpoint changed/)]);
  }, 20_000);

  it("is where the system goes, not where the letters of the link lead", () => {
    const base = temp();
    for (const dir of ["a/b", "work/b"]) mkdirSync(join(base, dir), { recursive: true });
    for (const dir of ["a", "work"]) writeFileSync(join(base, dir, "note.txt"), dir);
    symlinkSync(join(base, "a/b"), join(base, "work/link"));
    symlinkSync("link/../note.txt", join(base, "work/up"));
    expect(readFileSync(join(base, "work/up"), "utf8")).toBe("a");
    expect(realPath(join(base, "work/up"))).toBe(join(base, "a/note.txt"));
    // A typed name is tidied first, as every command does with its folder: `code` and `undo` must mean the same one.
    expect(realPath(join(base, "work") + "/link/../note.txt")).toBe(join(base, "work/note.txt"));
  });

  it("a session of a folder typed with .. behind a link is found again by undo", () => {
    const base = temp(), typed = join(base, "work") + "/link/../proj", store = join(base, "store");
    for (const dir of ["a/b", "work/proj"]) mkdirSync(join(base, dir), { recursive: true });
    symlinkSync(join(base, "a/b"), join(base, "work/link"));
    const file = join(base, "work/proj/note.txt");
    writeFileSync(file, "before");
    turnJournal(realPath(resolve(typed)), store, "one").apply({ path: "note.txt", before: "before", after: "after" } as FileChange);
    expect(readFileSync(file, "utf8")).toBe("after");
    expect(undoSession(store, "one", typed)).toEqual(["note.txt"]);
    expect(readFileSync(file, "utf8")).toBe("before");
  });

  it("ordinary links, plain names and names from the working folder are found as before", () => {
    const base = temp();
    mkdirSync(join(base, "real/in"), { recursive: true });
    symlinkSync("real", join(base, "one"));
    symlinkSync(join(base, "one/in"), join(base, "two"));
    for (const p of ["real/in", "one/in", "two", "two/", "real/./in", "real/in/../in"]) expect(realPath(base + "/" + p), p).toBe(join(base, "real/in"));
    expect(realPath(".")).toBe(process.cwd());
    expect(realPath("src")).toBe(join(process.cwd(), "src"));
    expect(realPath("/")).toBe("/");
  });

  it("a circle and a name that is not there are the system's own errors", () => {
    const base = temp();
    symlinkSync("b", join(base, "a"));
    symlinkSync("a", join(base, "b"));
    symlinkSync("nowhere", join(base, "gone"));
    const code = (p: string) => { try { return realPath(join(base, p)); } catch (e) { return (e as NodeJS.ErrnoException).code; } };
    expect(["a", "gone", "missing", "missing/x"].map(code)).toEqual(["ELOOP", "ENOENT", "ENOENT", "ENOENT"]);
  });

  // A disk that keeps "Proj" and also answers to "proj", as on a Mac, played by a stand-in for the system's answer.
  it("keeps the capitals that were typed when the system names the same place with others", () => {
    const base = temp();
    mkdirSync(join(base, "proj"));
    symlinkSync("proj", join(base, "link"));
    const mac = (p: string) => realpathSync.native(p).replace(/\/proj$/, "/Proj");
    expect(realPath(join(base, "proj"), mac)).toBe(join(base, "proj"));
    expect(realPath(join(base, "link"), mac)).toBe(join(base, "proj"));
  });

  it("the system's answer wins when the names lead elsewhere", () => {
    const base = temp();
    for (const dir of ["one", "two"]) mkdirSync(join(base, dir));
    const moved = (p: string) => (p === join(base, "link") ? join(base, "two") : realpathSync.native(p));
    symlinkSync("one", join(base, "link"));
    expect(realPath(join(base, "link"), moved)).toBe(join(base, "two"));
  });

  it("agrees with the system on many links made by chance, and always ends", async () => {
    const base = temp();
    let seed = 21;
    const pick = <T>(from: readonly T[]) => from[((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) >> 8) % from.length]!;
    // All of it lies four folders deep, so that no ".." leaves the test's own folder by more than it holds.
    const top = join(base, "x/x/x/x");
    const folders = ["", "a", "a/b", "c", "c/d"].map(d => join(top, d));
    for (const dir of folders) mkdirSync(dir, { recursive: true });
    const names = ["a", "b", "c", "d", "k", "l", "m", "n"];
    const way = () => Array.from({ length: 1 + pick([0, 1, 2, 3]) }, () => pick([...names, "..", ".."])).join("/");
    for (let i = 0; i < 40; i++) try { symlinkSync(pick([true, false, false]) ? join(top, pick(names)) : way(), join(pick(folders), pick(names))); } catch { /* the name is taken */ }
    const asked = Array.from({ length: 600 }, () => join(top, way()));
    const found = await child("real-place.ts", "realPath", "() => args.map(p => said(() => realPath(p)))", ...asked) as string[];
    const system = asked.map(p => { try { return realpathSync.native(p); } catch (e) { return "refused: " + (e as NodeJS.ErrnoException).code; } });
    expect(found).toEqual(system);
    expect(new Set(system.filter(s => !s.startsWith("refused"))).size).toBeGreaterThan(5);
    expect(system.some(s => s === "refused: ELOOP")).toBe(true);
  }, 20_000);

  it("the sandbox covers a linked settings folder where the system finds it", () => {
    const base = temp(), home = join(base, "home"), root = join(base, "root");
    for (const dir of ["home/deep", "store/deep", "store/keys", "home/keys", "root"]) mkdirSync(join(base, dir), { recursive: true });
    symlinkSync(join(base, "store/deep"), join(home, "s"));
    symlinkSync("s/../keys", join(home, ".ssh"));
    const argv = sandboxArgv(root, "true", "linux", home, () => true)!;
    expect(argv).toContain(join(base, "store/keys"));
    expect(argv).not.toContain(join(base, "home/keys"));
  });
});

it("no other file asks Node's plain realpathSync, which goes by the letters of a link", () => {
  const src = join(__dirname, "../..");
  const files = (readdirSync(src, { recursive: true }) as string[]).filter(f => f.endsWith(".ts") && !/__tests__|test-support/.test(f));
  expect(files.length).toBeGreaterThan(100);
  const code = (f: string) => readFileSync(join(src, f), "utf8").replace(/^import [^;]*;|^\s*(\*|\/[/*]).*$/gm, "");
  expect(files.filter(f => /\brealpath(Sync)?\b(?!\.native\b)/.test(code(f)))).toEqual([]);
});
