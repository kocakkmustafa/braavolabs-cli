import { beforeEach, expect, it, vi } from "vitest";

// The rules for names on Windows, with its path module and a made-up disk, so that they are checked on every system.
const disk = vi.hoisted(() => new Map<string, string | true>());
const gone = (code = "ENOENT") => Object.assign(new Error(code), { code });
vi.mock("node:path", async original => {
  const { win32 } = await original<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  const at = (path: string) => { const found = disk.get(path.replace(/(?<!:)\\$/, "").toLowerCase()); if (found === undefined) throw gone(); return found; };
  return { ...fs,
    lstatSync: (path: string) => { const found = at(path); return { isSymbolicLink: () => found !== true }; },
    readlinkSync: (path: string) => at(path),
    // Windows tidies a name before it looks.
    statSync: (path: string) => at((/^[A-Za-z]:/.test(path) ? "" : "C:") + path.split(/[\\/]/).reduce<string[]>((way, part) => (part === ".." ? way.slice(0, -1) : [...way, part]), []).join("\\")),
  };
});
const { asWritten, insideFolder, leadsTo, mayShareFolder } = await import("../real-place");
const { isThere } = await import("../search-links");

const WORK = "C:\\work", stands = (path: string, link: string | true = true) => void disk.set(path.toLowerCase(), link);
beforeEach(() => {
  disk.clear();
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
