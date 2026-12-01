import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RelaySessionStore } from "../relay-session-store";

const file = () => join(mkdtempSync(join(tmpdir(), "braavo-relay-session-")), "relay-session.json");

describe("RelaySessionStore", () => {
  it("round-trips an id, owner-only", () => {
    const path = file();
    const store = new RelaySessionStore(path);
    expect(store.load()).toBeNull();
    store.save("sess_abc");
    expect(store.load()).toBe("sess_abc");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("clear() forgets the id and is idempotent", () => {
    const store = new RelaySessionStore(file());
    store.save("sess_abc");
    store.clear();
    store.clear();
    expect(store.load()).toBeNull();
  });

  it("malformed, oversized or padded content counts as nothing stored", () => {
    const path = file();
    const store = new RelaySessionStore(path);
    for (const text of ["", "not json", "{}", '{"sessionId":42}', '{"sessionId":""}', `{"sessionId":"${"x".repeat(201)}"}`, '{"sessionId":" sess "}']) {
      writeFileSync(path, text);
      expect(store.load(), text).toBeNull();
    }
  });

  it("an unwritable path never throws (persistence is best effort)", () => {
    const store = new RelaySessionStore("/proc/definitely/not/writable/relay-session.json");
    expect(() => store.save("sess_x")).not.toThrow();
    expect(store.load()).toBeNull();
  });
});
