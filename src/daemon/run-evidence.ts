import { join } from "node:path";
import { currentText, pinDirectory, textDigest } from "./turn-rewind";
import type { HookEvent } from "./event-hooks";
import type { FileChange } from "./coder";

type Check = { kind: HookEvent | "preWrite" | "postWrite" | "command"; result: "passed" | "failed" | "unknown" | "not_run"; revision: number };
type FileState = "created" | "modified" | "unchanged" | "unverified";
export interface LocalReport {
  scope: "local_file_tools";
  run: "completed" | "partial" | "failed";
  verification: "unverified";
  revision: number;
  files: { file: number; state: FileState }[];
  checks: Check[];
  lastCheck: "none_observed" | "before_final_edit" | "current_revision";
  toolErrors: number;
}

// Only the active run holds paths and fingerprints. The report contains
// ordinal labels and fixed enums. Never parse model text or command output.
export class RunEvidence {
  private files = new Map<string, { initial: string | null; last: string | null }>();
  private checks: Check[] = [];
  private revision = 0;
  private errors = 0;
  finalAnswer = false;
  private checkRoot: () => void;
  constructor(private root: string) { this.checkRoot = pinDirectory(root); }

  edit(change: FileChange, rewind = false) {
    const before = change.before === null ? null : textDigest(change.before);
    const entry = this.files.get(change.path) ?? { initial: before, last: before };
    entry.last = rewind ? before : textDigest(change.after);
    this.files.set(change.path, entry);
    this.revision++;
  }

  check(kind: Check["kind"], result: Check["result"]) {
    this.checks.push({ kind, result, revision: this.revision });
  }
  error() { this.errors++; }

  report(ended: boolean): LocalReport {
    const files = Array.from(this.files, ([path, { initial, last }], index) => {
      let state: FileState = "unverified";
      try {
        this.checkRoot();
        const text = currentText(join(this.root, path));
        const actual = text === null ? null : textDigest(text);
        if (actual === last) state = initial === last ? "unchanged" : initial === null ? "created" : "modified";
      } catch { /* moved, linked, unreadable or outside the text limits */ }
      return { file: index + 1, state };
    });
    const complete = ended && this.finalAnswer && !this.errors && this.checks.every(c => c.result === "passed")
      && files.every(f => f.state !== "unverified");
    const last = this.checks.filter(check => check.result === "passed" || check.result === "failed").at(-1);
    const lastCheck = !last ? "none_observed" : last.revision === this.revision ? "current_revision" : "before_final_edit";
    return { lastCheck, scope: "local_file_tools", run: complete ? "completed" : this.revision ? "partial" : "failed",
      verification: "unverified", revision: this.revision, files, checks: this.checks, toolErrors: this.errors };
  }
}
