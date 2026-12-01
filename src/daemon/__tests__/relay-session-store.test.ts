import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RelaySessionStore } from "../relay-session-store";

const dir = () => mkdtempSync(join(tmpdir(), "braavo-relay-session-"));
const file = () => join(dir(), "relay-session.json");

describe("RelaySessionStore", () => {
  it("round-trips id and command cursor, owner-only", () => {
    const path = file();
    const store = new RelaySessionStore(path);
    expect(store.load()).toBeNull();
    store.save("sess_abc", 7);
    expect(store.load()).toEqual({ sessionId: "sess_abc", commandSeq: 7 });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("a session saved for one API is never resumed for another", () => {
    const store = new RelaySessionStore(file());
    store.save("sess_abc", 3, "https://braavolabs.com/api/v1");
    expect(store.load("https://braavolabs.com/api/v1")).toEqual({ sessionId: "sess_abc", commandSeq: 3 });
    expect(store.load("https://other.example/api/v1")).toBeNull();
  });

  it("clear() forgets the session and is idempotent", () => {
    const store = new RelaySessionStore(file());
    store.save("sess_abc");
    store.clear();
    store.clear();
    expect(store.load()).toBeNull();
  });

  it("malformed, oversized or padded content counts as nothing stored; a bad cursor counts as 0", () => {
    const path = file();
    const store = new RelaySessionStore(path);
    for (const text of ["", "not json", "{}", '{"sessionId":42}', '{"sessionId":""}', `{"sessionId":"${"x".repeat(201)}"}`, '{"sessionId":" sess "}']) {
      writeFileSync(path, text);
      expect(store.load(), text).toBeNull();
    }
    for (const seq of ["-1", "1.5", '"7"', "null"]) {
      writeFileSync(path, `{"sessionId":"sess_a","commandSeq":${seq}}`);
      expect(store.load(), seq).toEqual({ sessionId: "sess_a", commandSeq: 0 });
    }
  });

  it("an unwritable location never throws (persistence is best effort)", () => {
    const blocker = file();
    writeFileSync(blocker, "a regular file, so it cannot be used as a directory");
    const store = new RelaySessionStore(join(blocker, "nested", "relay-session.json"));
    expect(() => store.save("sess_x", 1)).not.toThrow();
    expect(store.load()).toBeNull();
  });
});
