import { mkdirSync, mkdtempSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RelayBridge } from "../../forge/relay-bridge";
import { RelayCommandStore, RelaySessionStore } from "../relay-session-store";
import { expectMode } from "../../test-support/platform";

const dir = () => mkdtempSync(join(tmpdir(), "braavo-relay-session-"));
const file = () => join(dir(), "relay-session.json");

describe("RelaySessionStore", () => {
  it("round-trips id and command cursor, owner-only", () => {
    const path = file();
    const store = new RelaySessionStore(path);
    expect(store.load()).toBeNull();
    store.save("sess_abc", 7);
    expect(store.load()).toEqual({ sessionId: "sess_abc", commandSeq: 7 });
    expectMode(path, 0o600);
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

  it.each([true, false])("a cursor that cannot be kept forgets the session with receipts on: resumed from the older one, its commands would run again (%s)", once => {
    const path = file();
    const store = new RelaySessionStore(path, once);
    store.save("sess_abc", 3);
    mkdirSync(`${path}.tmp`); // the next write fails, as on a full disk
    store.save("sess_abc", 4);
    expect(new RelaySessionStore(path).load()).toEqual(once ? null : { sessionId: "sess_abc", commandSeq: 3 });
    rmdirSync(`${path}.tmp`);
    store.save("sess_abc", 5);
    expect(new RelaySessionStore(path).load()).toEqual({ sessionId: "sess_abc", commandSeq: 5 });
  });

  it("an unwritable location never throws (persistence is best effort)", () => {
    const blocker = file();
    writeFileSync(blocker, "a regular file, so it cannot be used as a directory");
    const store = new RelaySessionStore(join(blocker, "nested", "relay-session.json"));
    expect(() => store.save("sess_x", 1)).not.toThrow();
    expect(store.load()).toBeNull();
  });
});

describe("RelayCommandStore (relay commands v2)", () => {
  it("keeps ids and outcomes over a restart, owner-only, the newest 250, and forgets them with the session", () => {
    const path = join(dir(), "relay-commands.json");
    const store = new RelayCommandStore(path);
    expect(store.load()).toEqual([]);
    for (let i = 0; i < 260; i++) store.put(`steer cmd_${String(i).padStart(8, "0")}`, { outcome: "written" });
    store.put("kill cmd_90000001", null);
    const again = new RelayCommandStore(path).load();
    expect(again).toHaveLength(250);
    expect(again.at(-1)).toEqual(["kill cmd_90000001", null]);
    expect(again.at(-2)).toEqual(["steer cmd_00000259", { outcome: "written" }]);
    expectMode(path, 0o600);
    store.clear();
    expect(new RelayCommandStore(path).load()).toEqual([]);
  });

  it("unreadable content counts as empty, foreign entries are left out, an unwritable place never throws", () => {
    const path = join(dir(), "relay-commands.json");
    for (const text of ["", "not json", "{}", "[1,null,[]]", '[["rm cmd_00000001",null],["steer x",null],["steer cmd_00000001",{"outcome":4}]]']) {
      writeFileSync(path, text);
      expect(new RelayCommandStore(path).load(), text).toEqual([]);
    }
    expect(new RelayCommandStore(join(path, "below-a-file.json")).put("kill cmd_00000001", null)).toBe(false); // and it says so
  });

  it("a message that was refused because it could not be noted stays refused, also when a later write keeps it", async () => {
    const path = join(dir(), "relay-commands.json");
    let push!: (raw: unknown) => void;
    const told: unknown[] = [], ran: string[] = [];
    const transport = {
      register: async () => ({ sessionId: "s1" }), postEvent: async (_id: string, event: unknown) => { told.push(event); },
      subscribeCommands: (_id: string, on: typeof push) => { push = on; return () => undefined; },
    };
    const bridge = new RelayBridge(transport as never, {
      onSteer: (message: string) => { ran.push(message); return "written"; }, onApprove: async () => undefined, onReject: async () => undefined, onKill: async () => undefined,
    } as never, { receipts: true, memory: new RelayCommandStore(path) });
    await bridge.start({ surface: "cli" } as never);
    mkdirSync(`${path}.tmp`); // the next write fails, as on a full disk
    push({ type: "steer", message: "one", commandId: "cmd_00000001" });
    await new Promise(r => setTimeout(r, 20));
    rmdirSync(`${path}.tmp`);
    push({ type: "steer", message: "two", commandId: "cmd_00000002" });
    await new Promise(r => setTimeout(r, 20));
    expect(ran).toEqual(["two"]);
    expect(told).toEqual([
      expect.objectContaining({ commandId: "cmd_00000001", outcome: "refused_not_taken" }),
      expect.objectContaining({ commandId: "cmd_00000002", outcome: "written" }),
    ]);
    // After a restart an id without an outcome is told as "may have run": this one did not.
    expect(new RelayCommandStore(path).load()).toEqual([
      ["steer cmd_00000001", { outcome: "refused_not_taken" }], ["steer cmd_00000002", { outcome: "written" }],
    ]);
    await bridge.stop();
  });
});
