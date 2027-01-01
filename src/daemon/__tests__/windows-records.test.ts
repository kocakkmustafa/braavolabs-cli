import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WINDOWS } from "../../test-support/platform";
import { draftState } from "../draft-state";
import { outside } from "../real-place";
import { savedReview } from "../saved-review";

// What Windows answers differently: no way from one drive to another, 0o666 for every file, and no folder that can be opened for sync.
const real = Object.getOwnPropertyDescriptor(process, "platform")!;
const cleanup: (() => void)[] = [];
afterEach(() => { Object.defineProperty(process, "platform", real); while (cleanup.length) cleanup.pop()!(); });
const same = (p: string) => p;
const REFUSED = { drafts: "Local draft unavailable or superseded.", review: "Review history or files changed." };

describe("a place outside another one", () => {
  it.each<[string, string, boolean]>([
    ["D:\\work\\shop", "C:\\Users\\a\\.braavo\\checkpoints", true], ["C:\\Users\\a\\shop", "C:\\Users\\a\\.braavo", true],
    ["C:\\shop", "C:\\shop", false], ["C:\\shop", "C:\\shop\\.braavo", false], ["C:\\shop", "c:\\SHOP\\.braavo", false], ["C:\\Users\\a", "C:\\Users", true],
  ])("on Windows: %s and %s", (first, second, apart) => expect(outside(first, second, win32, same)).toBe(apart));

  it("is asked for the system's own names too: one folder can have several", () => {
    const final = (p: string) => p.replace("S:\\", "C:\\work\\").replace("RUNNER~1", "runneradmin");
    expect(outside("S:\\shop", "C:\\work\\shop\\.braavo", win32, final)).toBe(false);
    expect(outside("S:\\shop", "C:\\work\\other", win32, final)).toBe(true);
    expect(outside("C:\\Users\\RUNNER~1\\shop", "C:\\Users\\runneradmin\\shop\\.braavo", win32, final)).toBe(false);
    expect(outside("/a/Shop", "/a/shop/.braavo", posix, p => p.toLowerCase())).toBe(false);
  });

  it("also of a folder that is not there yet", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "outside-")));
    cleanup.push(() => rmSync(base, { recursive: true, force: true }));
    expect(outside(join(base, "shop"), join(base, "home", "reviews"))).toBe(true);
    expect(outside(join(base, "shop"), join(base, "shop", "reviews"))).toBe(false);
  });
});

describe("the private records where every file shows 0o666", () => {
  const fixture = () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "windows-records-"))), config = join(base, "config"), project = join(base, "project");
    cleanup.push(() => rmSync(base, { recursive: true, force: true }));
    mkdirSync(project);
    mkdirSync(join(config, "reviews"), { recursive: true });
    for (const file of ["local-drafts-v1.sqlite", "reviews/writer.sqlite", "reviews/history.sqlite"]) { writeFileSync(join(config, file), ""); chmodSync(join(config, file), 0o666); }
    chmodSync(join(config, "reviews"), 0o777);
    return { config, project };
  };
  const open = { drafts: (f: ReturnType<typeof fixture>) => draftState(f.config, f.project, "work"), review: (f: ReturnType<typeof fixture>) => savedReview(f.config, f.project, "one", true, "local") };

  it.each(["drafts", "review"] as const)("Windows: the %s open", what => {
    const f = fixture();
    Object.defineProperty(process, "platform", { value: "win32" });
    const store = open[what](f);
    cleanup.push(store.close);
    if ("apply" in store) expect(store.apply({ path: "a.txt", before: null, after: "text", diff: "" }, "")("keep")).toBeUndefined();
  });

  // On Windows too, where the files really show 0o666, this is the rule of the other systems.
  it.each(["drafts", "review"] as const)("anywhere else a file others may read is refused: the %s", what => {
    if (WINDOWS) Object.defineProperty(process, "platform", { value: "linux" });
    expect(() => open[what](fixture())).toThrow(REFUSED[what]);
  });
});
