import { statSync } from "node:fs";
import { tmpdir } from "node:os";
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
