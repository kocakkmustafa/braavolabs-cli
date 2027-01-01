import { beforeEach, expect, it, vi } from "vitest";
import { insideRoot } from "../coder";
import { isProtectedIn, isProtectedPath } from "../protected-paths";
import { asWritten, insideFolder, leadsTo, mayShareFolder } from "../real-place";
import { isThere } from "../search-links";

// The rules for names on Windows, with its path module and a made-up disk, so that they are checked on every system.
const disk = vi.hoisted(() => new Map<string, string | true>());
/** Other names of what is on it: a short name, a letter given to a folder, the capitals as they are kept. */
const also = vi.hoisted(() => new Map<string, string>());
const gone = (code = "ENOENT") => Object.assign(new Error(code), { code });
vi.mock("node:path", async original => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  const at = (path: string) => { const found = disk.get(path.replace(/(?<!:)\\$/, "").toLowerCase()); if (found === undefined) throw gone(); return found; };
  // The system's own name, part by part.
  const own = (path: string) => path.split("\\").filter(Boolean).reduce((way, part) => {
    const next = way ? `${way}\\${part}` : part;
    return also.get(next.toLowerCase()) ?? next;
  }, path.startsWith("\\\\") ? "\\" : "");
  const native = (path: string) => { const name = own(path).replace(/:$/, ":\\"); at(name); return name; };
  return { ...fs, realpathSync: Object.assign(native, { native }),
    existsSync: (path: string) => { try { native(path); return true; } catch { return false; } },
    lstatSync: (path: string, options?: { throwIfNoEntry?: boolean }) => {
      let found: string | true;
      try { found = at(own(path)); } catch (error) { if (options?.throwIfNoEntry === false) return undefined; throw error; }
      return { isSymbolicLink: () => found !== true, isDirectory: () => true };
    },
    readlinkSync: (path: string) => at(path),
    // Windows tidies a name before it looks.
    statSync: (path: string) => at((/^[A-Za-z]:/.test(path) ? "" : "C:") + path.split(/[\\/]/).reduce<string[]>((way, part) => (part === ".." ? way.slice(0, -1) : [...way, part]), []).join("\\")),
  };
});

const WORK = "C:\\work", stands = (path: string, link: string | true = true) => void disk.set(path.toLowerCase(), link);
const named = (name: string, of: string) => void also.set(name.toLowerCase(), of);
beforeEach(() => {
  disk.clear(); also.clear();
  for (const path of ["C:\\", WORK, `${WORK}\\src`, `${WORK}\\secret.txt`, "C:\\out", "C:\\out\\in", "C:\\out\\secret.txt"]) stands(path);
  stands(`${WORK}\\link`, "C:\\out\\in");
});

it("counts both places of a name that goes up behind a link, with either slash", () => {
  for (const name of ["link/../secret.txt", "link\\..\\secret.txt", "src/../link\\../secret.txt", `${WORK}\\link/../secret.txt`, "C:/work/link/../secret.txt", "\\work\\link\\..\\secret.txt"]) {
    expect(leadsTo(WORK, name), name).toEqual([`${WORK}\\secret.txt`, "C:\\out\\secret.txt"]);
    expect(insideFolder(WORK, name), name).toBe(false);
  }
  for (const name of ["src/../secret.txt", "src\\..\\secret.txt", "new/../secret.txt", "secret.txt", "C:/work/secret.txt", "C:secret.txt"]) {
    expect(leadsTo(WORK, name), name).toEqual([`${WORK}\\secret.txt`]);
    expect(insideFolder(WORK, name), name).toBe(true);
  }
  for (const name of ["..\\out\\secret.txt", "D:\\secret.txt", "\\secret.txt", "link\\x"]) expect(insideFolder(WORK, name), name).toBe(false);
});

it("says that two folders may be shared when one place of theirs is", () => {
  expect(mayShareFolder(`${WORK}\\link\\..\\secret.txt`, "C:\\out")).toBe(true);
  expect(mayShareFolder(`${WORK}\\link\\..\\secret.txt`, WORK)).toBe(true);
  expect(mayShareFolder(WORK, "C:\\out")).toBe(false);
});

it("finds a name only when each way up in it is there too", () => {
  expect(asWritten(WORK, "l*k/../secret.txt")).toBe(`${WORK}\\l*k/../secret.txt`);
  expect(isThere(WORK, "secret.txt")).toBe(true);
  expect(isThere(WORK, "src/../secret.txt")).toBe(true);
  for (const name of ["l*k/../secret.txt", "l*k\\..\\secret.txt", "src\\..\\l*k\\..\\secret.txt", "nothing.txt"]) expect(isThere(WORK, name), name).toBe(false);
});

it("says that two folders may be shared when they are one under another name", () => {
  for (const path of ["C:\\long folder", "C:\\long folder\\in", "\\\\box\\share", "\\\\box\\share\\a", "\\\\box\\share\\b"]) stands(path);
  named("c:\\longfo~1", "C:\\long folder"); // a short name
  named("s:", "C:\\long folder"); // a letter given to a folder
  named("z:", "\\\\box\\share"); // and to a share
  for (const [a, b, shared] of [
    ["C:\\LONGFO~1", "C:\\long folder\\in", true], ["S:\\in", "C:\\long folder", true], ["S:\\", "C:\\LONGFO~1\\new", true], ["Z:\\a", "\\\\box\\share\\a", true],
    ["\\\\box\\share\\a", "\\\\192.0.2.1\\share\\a", true], ["\\\\box\\share\\a", WORK, true], // a computer has several names: not known
    ["C:\\WORKFO~1", WORK, true], ["E:\\gone", WORK, true], // not there, or not known
    [`${WORK}.`, "C:\\out", true], [`${WORK} `, "C:\\out", true], ["C:\\out::$INDEX_ALLOCATION", WORK, true], ["C:\\out:more", WORK, true],
    ["Z:\\a", "\\\\box\\share\\b", false], ["S:\\in", WORK, false], ["C:\\LONGFO~1", WORK, false], [WORK, "C:\\new", false],
  ] as const) {
    expect(mayShareFolder(a, b), `${a} ${b}`).toBe(shared);
    expect(mayShareFolder(b, a), `${b} ${a}`).toBe(shared);
  }
});

it("holds a name that Windows reads otherwise for no known place", () => {
  for (const name of ["link.\\secret.txt", "link \\secret.txt", "link::$INDEX_ALLOCATION\\secret.txt", "src\\new.", "NUL", "src\\com1.txt", "new\\lpt1", "src\\...\\a.ts"]) {
    expect(leadsTo(WORK, name), name).toBeUndefined();
    expect(insideFolder(WORK, name), name).toBe(false);
  }
  for (const name of ["src\\a.b.ts", ".\\src\\..\\src", "console.ts", "com10", "src\\.env"]) expect(insideFolder(WORK, name), name).toBe(true);
});

it("takes a file of the project only under its own name", () => {
  for (const path of [`${WORK}\\package.json`, `${WORK}\\.github`, `${WORK}\\Notes~1.md`]) stands(path);
  named(`${WORK}\\packag~1.jso`, `${WORK}\\package.json`);
  named(`${WORK}\\github~1`, `${WORK}\\.github`);
  named(`${WORK}\\shrt`, `${WORK}\\.github`); // a short name somebody gave
  named("s:", WORK);
  for (const name of ["PACKAG~1.JSO", "GITHUB~1\\new.yml", "GIT~1\\config", "shrt\\new.yml", "package.json.", "package.json ", "package.json::$DATA", ".git.\\config", ".git \\config", ".git::$INDEX_ALLOCATION\\config",
    "src\\NEWFIL~1.TS", "src\\nul", "src\\aux.ts", "new \\a.ts", "src\\.. \\a.ts"]) expect(() => insideRoot(WORK, name), name).toThrow(/leaves the project/);
  for (const name of ["src\\new.ts", "new\\deep\\a.ts", "Notes~1.md", "SRC\\new.ts", "PACKAGE.json"]) expect(insideRoot(WORK, name), name).toBe(`${WORK}\\${name}`);
  expect(insideRoot(WORK, ".")).toBe(WORK);
  expect(insideRoot("S:\\", "src\\new.ts")).toBe("S:\\src\\new.ts");
  expect(() => insideRoot("S:\\", "PACKAG~1.JSO")).toThrow(/leaves the project/);
  expect(() => insideRoot(WORK, "C:\\work.\\a.ts")).toThrow(/outside the project/);
});

it("protects every name that may be another one of a protected file", () => {
  for (const name of ["package.json.", "package.json ", "package.json. .", "PACKAG~1.JSO", "package.json::$DATA", ".GITHU~1/workflows/ci.yml", ".github./workflows/ci.yml", ".github /x", ".git::$INDEX_ALLOCATION/config", "a/GIT~1/config", "PACKAGE.JSON"]) {
    expect(isProtectedPath(name), name).toBe(true);
    expect(isProtectedIn(WORK, name), name).toBe(true);
  }
  for (const name of ["src/a.ts", "a.b/c", "..foo", "src\\package.json.bak", "a~b.ts"]) expect(isProtectedPath(name), name).toBe(false);
  for (const name of ["package.json.", "a~1.ts"]) expect(isProtectedPath(name, false), name).toBe(false); // ordinary names elsewhere
});
