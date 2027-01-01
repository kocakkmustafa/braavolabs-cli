import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexHomeEnv, codexHomeProblem, personCodexHomes, prepareCodexHome } from "../codex-home";

// MAL-10: the own codex home must never lead to the person's codex home. Every path is made up, below a temporary folder.
let base: string;
let person: string;
let own: string;
let homes: string[];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "braavo-codex-home-"));
  person = join(base, ".codex");
  own = join(base, ".braavo", "codex-home");
  homes = personCodexHomes({}, base);
  mkdirSync(join(person, "inside"), { recursive: true });
  writeFileSync(join(person, "auth.json"), "made-up");
  chmodSync(person, 0o755);
  mkdirSync(join(base, ".braavo"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const untouched = () => {
  expect(readFileSync(join(person, "auth.json"), "utf8")).toBe("made-up");
  expect(statSync(person).mode & 0o777).toBe(0o755);
};

// Each of these also looks at the rights of the two folders (0o700, 0o755), and Windows has no such bits.
describe.skipIf(process.platform === "win32")("own codex home (MAL-10)", () => {
  it("is created with private rights, and a second start with codex's own login file passes", () => {
    expect(prepareCodexHome(own, homes)).toEqual({ home: realpathSync(own) });
    expect(statSync(own).mode & 0o777).toBe(0o700);
    writeFileSync(join(own, "auth.json"), "{}");
    expect(prepareCodexHome(own, homes).problem).toBeUndefined();
    untouched();
  });

  it("refuses a link: to the person's home, into it, elsewhere, to nothing", () => {
    mkdirSync(join(base, "elsewhere"));
    for (const target of [person, join(person, "inside"), join(base, "elsewhere"), join(base, "missing")]) {
      symlinkSync(target, own);
      expect(prepareCodexHome(own, homes).problem, target).toContain("is a link or not a folder");
      rmSync(own);
    }
    expect(existsSync(join(base, "missing"))).toBe(false);
    untouched();
  });

  it("refuses a folder that really lies in the person's home, before anything is created there", () => {
    rmSync(join(base, ".braavo"), { recursive: true });
    symlinkSync(person, join(base, ".braavo"));
    expect(prepareCodexHome(own, homes).problem).toContain("same place");
    expect(existsSync(join(person, "codex-home"))).toBe(false);
    untouched();
  });

  it("refuses when the person's own CODEX_HOME names it or lies in it, and when ~/.codex is a link to it", () => {
    mkdirSync(own);
    for (const named of [own, join(own, "sub")])
      expect(codexHomeProblem(own, personCodexHomes({ CODEX_HOME: named }, base)), named).toContain("same place");
    renameSync(person, join(base, "old"));
    symlinkSync(own, person);
    expect(codexHomeProblem(own, homes)).toContain("same place");
  });

  it("does not take the home Braavolabs itself set for the person's (a braavo started inside that session)", () => {
    expect(personCodexHomes({ ...codexHomeEnv(own) }, base)).toEqual([person]);
    expect(personCodexHomes({ CODEX_HOME: "/x", BRAAVO_CODEX_HOME: own }, base)).toEqual([person, "/x"]);
  });

  it("refuses a login file that is a link or a second name of the person's file", () => {
    mkdirSync(own);
    const auth = join(own, "auth.json");
    symlinkSync(join(person, "auth.json"), auth);
    expect(prepareCodexHome(own, homes).problem).toContain("login file");
    rmSync(auth);
    linkSync(join(person, "auth.json"), auth);
    expect(prepareCodexHome(own, homes).problem).toContain("login file");
    rmSync(auth);
    expect(prepareCodexHome(own, homes).problem).toBeUndefined();
    untouched();
  });

  it("refuses in words when the folder cannot be made", () => {
    rmSync(join(base, ".braavo"), { recursive: true });
    writeFileSync(join(base, ".braavo"), "a file");
    expect(prepareCodexHome(own, homes).problem).toMatch(/cannot be checked or created \((ENOTDIR|EEXIST)\)/);
  });
});
