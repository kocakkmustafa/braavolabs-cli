import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeFolder, WINDOWS } from "../../test-support/platform";
import { policyDecision } from "../acp";
import { insideRoot } from "../coder";
import { mayShareFolder } from "../real-place";

// What the system itself makes of these names; the rules are checked everywhere in windows-places.test.ts, with a made-up disk.
const ends: (() => unknown)[] = [];
afterEach(async () => { while (ends.length) await ends.pop()!(); });
function folder(name: string): string {
  const top = realpathSync.native(mkdtempSync(join(tmpdir(), "braavo-names-"))), dir = join(top, name);
  ends.push(() => removeFolder(top));
  mkdirSync(join(dir, ".github"), { recursive: true }); mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), "{}"); writeFileSync(join(dir, "src", "long name.ts"), "x");
  return dir;
}
const cmd = (line: string) => spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), ["/d", "/s", "/c", `"${line}"`], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();

// Only Windows gives one file several names: short ones, letters for folders, names it tidies.
describe.runIf(WINDOWS)("names on a real Windows disk", () => {
  it("takes a file only under its own name, and asks for every other one", () => {
    const root = folder("project");
    const short = cmd(`for %I in ("${join(root, "src", "long name.ts")}") do @echo %~nxsI`);
    for (const name of ["package.json.", "package.json ", "package.json::$DATA", "PACKAG~1.JSO", "GITHUB~1\\new.yml", ".github.\\new.yml", "src\\nul", ...(short && short !== "long name.ts" ? [`src\\${short}`] : [])]) {
      expect(() => insideRoot(root, name), name).toThrow(/leaves the project/);
      expect(policyDecision("edits", "edit", [name], root), name).not.toBe("allow");
    }
    for (const name of ["package.json", "SRC\\Long Name.ts", "src\\new.ts", "new\\deep\\a.ts"]) expect(insideRoot(root, name), name).toBe(join(root, name));
    expect(policyDecision("edits", "edit", ["src\\new.ts"], root)).toBe("allow");
  });

  it("knows a folder by its short name and by a letter given to it", () => {
    const one = folder("first long folder"), other = folder("second long folder");
    const short = cmd(`for %I in ("${one}") do @echo %~sI`);
    expect(mayShareFolder(short, join(one, "src"))).toBe(true);
    const letter = [..."QRTUVW"].map(l => `${l}:`).find(l => !existsSync(`${l}\\`))!;
    const subst = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "subst.exe");
    execFileSync(subst, [letter, one]);
    ends.push(() => execFileSync(subst, [letter, "/d"]));
    expect(mayShareFolder(`${letter}\\src`, one)).toBe(true);
    expect(mayShareFolder(`${letter}\\src`, other)).toBe(false);
    expect(insideRoot(`${letter}\\`, "src\\new.ts")).toBe(`${letter}\\src\\new.ts`);
  });
});
