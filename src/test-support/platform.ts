import { rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { expect } from "vitest";

export const WINDOWS = process.platform === "win32";

/** A short folder for made-up files: some tests measure the length of the names that lie in it. Windows has no /tmp. */
export const SHORT_TMP = WINDOWS ? tmpdir() : "/tmp";

/**
 * Who may read and write a file or folder. Windows has no such bits: Node shows 0o666 for every file there, and the access list
 * inherited from the person's own folder decides. So there only the existence is checked.
 */
export function expectMode(path: string, mode: number): void {
  const stat = statSync(path);
  if (!WINDOWS) expect(stat.mode & 0o777).toBe(mode);
}

/**
 * Removes a folder of a test with all that is in it. Windows refuses while a program that was just ended still stands in the folder,
 * so there it is tried again for a few seconds; a folder that stays in use still fails the test.
 */
export async function removeFolder(dir: string): Promise<void> {
  for (let left = WINDOWS ? 50 : 0; ; left--) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch (error) { if (left <= 0 || !["EPERM", "EBUSY", "ENOTEMPTY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    await pause(100);
  }
}
