import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TurnLog } from "../approval-summary";

// BRA-236 round 12. P1: between `|` / `|&` and the first word, blanks, `(` and `{` are skipped (`x | (sh)`, `x | { sh; }`): the shell inside a group is still a pipe into a shell.
// P2: nine more KNOWN ESCAPES, pinned as "not seen" (kind `escape` in fixtures/background-inputs-r12.json): a prefix word in front of the shell, a shell reading a substitution.
interface Row { i: string; e: "unknown" | "clean"; k: "bg" | "escape" }
const rows = JSON.parse(readFileSync(join(__dirname, "fixtures", "background-inputs-r12.json"), "utf8")) as Row[];

const verdictOf = (command: string): ReturnType<TurnLog["summaryFor"]>["test"] => {
  const log = new TurnLog();
  log.observe({ sessionUpdate: "tool_call", toolCallId: "bg", kind: "execute", status: "in_progress", title: "bg", rawInput: { command } });
  log.observe({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "completed" });
  log.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command: "npm test" } });
  log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
  return log.summaryFor({ kind: "execute", toolCallId: "req", rawInput: { command: "ls" } }).test;
};

describe("r12 · P1: a shell in a group after a pipe", () => {
  it.each(rows.filter(r => r.e === "unknown").map((r, n) => [n, r] as const))("unknown #%i", (_n, r) => {
    expect(verdictOf(r.i), r.i).toMatchObject({ state: "ran", run: { status: "unknown" }, stale: true });
  });
});
describe("r12 · P2: known escapes (nine) are still not seen", () => {
  it.each(rows.filter(r => r.k === "escape").map((r, n) => [n, r] as const))("known escape #%i", (_n, r) => {
    expect(verdictOf(r.i), r.i).toMatchObject({ state: "ran", run: { status: "passed" }, stale: false });
  });
  it("there are nine", () => { expect(rows.filter(r => r.k === "escape").length).toBe(9); });
});
