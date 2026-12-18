import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { savedReview } from "../saved-review";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "saved-review-"));
  cleanup.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project");
  const dir = join(base, "config");
  mkdirSync(root);
  const open = (create = false, model = "local") => {
    const s = savedReview(dir, root, "one", create, model);
    let closed = false;
    const close = () => { if (!closed) s.close(); closed = true; };
    cleanup.push(close);
    return { ...s, close };
  };
  const file = join(root, "file");
  const a = open(true);
  a.append("user", "task");
  a.apply({ path: "file", before: null, after: "first", diff: "" }, "first answer")("keep");
  return { a, file, dir, root, open };
}

it("rewinds repeated edits and creation with their dialogue and refuses stale revisions", () => {
  const { a, open, file } = fixture();
  const old = a.view().revision;
  a.apply({ path: "file", before: "first", after: "second", diff: "" }, "second answer")("keep");
  a.append("assistant", "done");
  expect(() => open()).toThrow();
  a.close();
  expect(() => open(true)).toThrow();
  expect(() => open(false, "different")).toThrow();
  const b = open();
  expect(() => b.rewind(old)).toThrow();
  expect(readFileSync(file, "utf8")).toBe("second");
  b.rewind(b.view().revision);
  expect(b.view().messages.map(m => m.content)).toEqual(["task", "first answer"]);
  expect(readFileSync(file, "utf8")).toBe("first");
  b.close();
  const c = open();
  c.rewind(c.view().revision);
  expect(existsSync(file)).toBe(false);
  expect(c.view().messages.map(m => m.content)).toEqual(["task"]);
});

it.each(["drift", "replacement", "link"])("preserves an external %s and refuses to advance history", mode => {
  const { a, file, open } = fixture();
  const revision = a.view().revision;
  if (mode !== "drift") renameSync(file, file + ".saved");
  if (mode === "link") symlinkSync(file + ".saved", file);
  else writeFileSync(file, mode === "replacement" ? "first" : "foreign");
  expect(() => a.rewind(revision)).toThrow();
  a.close();
  expect(() => open()).toThrow();
  expect(readFileSync(file, "utf8")).toBe(mode === "drift" ? "foreign" : "first");
});

it("rejects concurrent history changes and preserves both sides of the conflict", () => {
  const { a, file, dir, open } = fixture();
  const revision = a.view().revision;
  const db = new DatabaseSync(join(dir, "reviews", "history.sqlite"));
  try {
    db.exec("UPDATE reviews SET data='external'");
    expect(() => a.rewind(revision)).toThrow();
    a.close();
    expect(() => open()).toThrow();
    expect(db.prepare("SELECT data FROM reviews").get()?.data).toBe("external");
    expect(readFileSync(file, "utf8")).toBe("first");
  } finally { db.close(); }
});

it("reserves rewind space when a later message would overflow the session", () => {
  const { a, file } = fixture();
  const revision = a.view().revision;
  expect(() => a.append("assistant", "a".repeat(15_000_000))).toThrow();
  a.rewind(revision);
  expect(existsSync(file)).toBe(false);
  expect(a.view().messages.map(m => m.content)).toEqual(["task"]);
});
