import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayBridge, type RelayTransport } from "../relay-bridge";
import type { SessionEventInput, SessionRegistration } from "../relay-protocol";
import {
  type BridgedChildLike,
  makeChildRef,
  makeSpawnBridgeHandlers,
  type SpawnImplBridged,
  spawnVendorBridged,
} from "../spawn";

const SECRET_KEY = "sk-ant-SUPERSECRET0123456789abcdef0123456789";

/** In-memory fake transport — same shape as relay-bridge.test.ts's helper
 * (kept local/self-contained, matching this test suite's existing style). */
function fakeTransport(sessionId = "sess_bridge_1") {
  const registerCalls: SessionRegistration[] = [];
  const postCalls: SessionEventInput[] = [];
  let onCmd: ((raw: unknown) => void) | null = null;
  let unsubscribed = false;

  const transport: RelayTransport = {
    async register(reg) {
      registerCalls.push(reg);
      return { sessionId };
    },
    async postEvent(_sessionId, ev) {
      postCalls.push(ev);
    },
    subscribeCommands(_sessionId, cb) {
      onCmd = cb;
      return () => {
        unsubscribed = true;
      };
    },
  };

  return {
    transport,
    registerCalls,
    postCalls,
    emitCmd: (raw: unknown) => onCmd?.(raw),
    get unsubscribed() {
      return unsubscribed;
    },
  };
}

/** Fake piped child: stdout/stderr `data` emitters, an stdin write sink, a
 * kill-signal recorder, and error/exit emitters — drives BridgedChildLike
 * headlessly, no real process. */
function fakeBridgedChild() {
  let endStdout: (() => void) | undefined;
  const stdoutCbs: Array<(chunk: Buffer | string) => void> = [];
  const stderrCbs: Array<(chunk: Buffer | string) => void> = [];
  const errorCbs: Array<(err: Error) => void> = [];
  const exitCbs: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const stdinWrites: string[] = [];
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];

  const child: BridgedChildLike = {
    stdout: {
      on: (ev, cb) => {
        if (ev === "data") stdoutCbs.push(cb);
      },
      once: (_ev: "end", cb: () => void) => {
        endStdout = cb;
      },
    },
    stderr: {
      on: (ev, cb) => {
        if (ev === "data") stderrCbs.push(cb);
      },
    },
    stdin: {
      write: (data: string, done) => {
        stdinWrites.push(data);
        done?.();
      },
    },
    on: (ev: "error" | "exit", cb: any) => {
      if (ev === "error") errorCbs.push(cb);
      else exitCbs.push(cb);
    },
    kill: (signal) => {
      killSignals.push(signal);
    },
  };

  return {
    child,
    endStdout: () => endStdout?.(),
    emitStdout: (chunk: string | Buffer) => stdoutCbs.forEach((cb) => cb(chunk)),
    emitStderr: (chunk: string) => stderrCbs.forEach((cb) => cb(chunk)),
    emitExit: (code: number | null, signal: NodeJS.Signals | null = null) => exitCbs.forEach((cb) => cb(code, signal)),
    emitError: (err: Error) => errorCbs.forEach((cb) => cb(err)),
    stdinWrites,
    killSignals,
  };
}

/** Build a (bridge, transport-hooks, childRef) triple wired the same way
 * braavo.ts's `spawn --bridge` production code wires them. */
function setup(onIgnored?: (kind: "approve" | "reject", actionId: string) => void) {
  const fakeT = fakeTransport();
  const childRef = makeChildRef();
  const handlers = makeSpawnBridgeHandlers(childRef, onIgnored ?? (() => {}), (text) => {
    void bridge.emitAudit(text);
  });
  const bridge = new RelayBridge(fakeT.transport, handlers);
  return { fakeT, childRef, bridge };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// Typed loosely — vi.spyOn's overload resolution for process.stdout.write's
// multi-signature type doesn't narrow cleanly across a hoisted `let`; the
// runtime behavior (mock + restore) is all these tests need.
let stdoutSpy: any;
let stderrSpy: any;
afterEach(() => {
  stdoutSpy?.mockRestore();
  stderrSpy?.mockRestore();
});

describe("spawnVendorBridged — TEE (terminal + relay, both directions)", () => {
  it("stdout/stderr chunks go to BOTH process.stdout/stderr AND bridge.emitOutput", async () => {
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const spawnImpl: SpawnImplBridged = () => fake.child;

    const p = spawnVendorBridged("/bin/claude", ["-p", "hi"], {
      cwd: "/work",
      bridge,
      childRef,
      label: "claude",
      spawnImpl,
    });
    expect(childRef.current).toBe(fake.child); // filled synchronously, before any command can arrive
    await tick(); // let bridge.start() land (see the "early output" gap test below)

    fake.emitStdout("hello from vendor stdout\n");
    fake.emitStderr("a warning on stderr\n");
    await tick();

    expect(stdoutSpy).toHaveBeenCalledWith("hello from vendor stdout\n");
    expect(stderrSpy).toHaveBeenCalledWith("a warning on stderr\n");

    const outputs = fakeT.postCalls.filter((e) => e.type === "output");
    expect(outputs).toHaveLength(2);
    const decoded = outputs.map((e) => (e.type === "output" ? Buffer.from(e.textB64, "base64").toString("utf8") : ""));
    expect(decoded).toEqual(["hello from vendor stdout\n", "a warning on stderr\n"]);

    fake.emitExit(0);
    expect(await p).toBe(0);
  });

  it("emitOutput applies client-side redaction to a secret in vendor output", async () => {
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
    await tick(); // let bridge.start() land

    fake.emitStdout(`using key ${SECRET_KEY} to authenticate\n`);
    await tick();

    // The TERMINAL still gets the raw, unredacted text (braavo never alters
    // what the user sees in their own terminal) — only the relay mirror is redacted.
    expect(stdoutSpy).toHaveBeenCalledWith(`using key ${SECRET_KEY} to authenticate\n`);

    const outputs = fakeT.postCalls.filter((e) => e.type === "output");
    expect(outputs).toHaveLength(1);
    const ev = outputs[0];
    if (ev.type !== "output") throw new Error("unreachable");
    const decoded = Buffer.from(ev.textB64, "base64").toString("utf8");
    expect(decoded).not.toContain(SECRET_KEY);
    expect(decoded).toContain("«redacted»");

    fake.emitExit(0);
    await p;
  });

  it("KNOWN GAP: output emitted before registration lands is silently dropped, not queued", async () => {
    // RelayBridge.post() no-ops until this.sessionId is set (see relay-bridge.ts,
    // "emit* no-ops before start()") — a deliberate, already-tested contract on
    // the ported core. The consequence for spawn --bridge specifically: a vendor
    // CLI that prints instantly (before the register() round-trip lands) has
    // that FIRST burst of output silently un-mirrored to the companion — it is
    // never buffered/replayed once the session id arrives. Terminal output is
    // unaffected (the TEE writes to the terminal unconditionally); only the
    // companion mirror loses this window. Documented here rather than "fixed"
    // silently, matching this feature's own stated policy of surfacing known
    // gaps instead of papering over them (see relay-transport.ts's header).
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });

    // Emitted BEFORE the register() microtask has had a chance to resolve.
    fake.emitStdout("instant output before the relay round-trip lands\n");
    await tick(); // now bridge.start() has landed

    expect(fakeT.postCalls.filter((e) => e.type === "output")).toEqual([]);

    fake.emitExit(0);
    await p;
  });
});

describe("BRA-338 — output split across pipe reads", () => {
  function start() {
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const done = spawnVendorBridged("/bin/vendor", [], { bridge, childRef, spawnImpl: () => fake.child });
    const read = () =>
      fakeT.postCalls
        .flatMap((e) => (e.type === "output" ? [Buffer.from(e.textB64, "base64").toString()] : []))
        .join("");
    return {
      ...fake,
      read,
      finish: () => {
        fake.emitExit(0);
        return done;
      },
      bridge,
    };
  }

  it.each([
    ["sk-abc", "defghij"],
    ["beA", "rer\n\t", "abcde", "fghij"],
    ["0123456789abcdef", "01234567+/_=.-XY"],
    ["s\u200bk-abcd", "\u2068efghij"],
  ])("withholds every fragment beginning with %s", async (...pieces) => {
    const run = start();
    await tick();
    for (const piece of pieces) run.emitStdout(piece);
    run.emitStdout(" ready\n");
    await run.finish();
    expect(run.read()).toMatch(/^(?:beArer\n\t)?«redacted» ready\n$/);
    for (const piece of pieces) expect(stdoutSpy).toHaveBeenCalledWith(piece);
  });

  it("keeps streams separate, forwards complete prompts and flushes a final word at EOF", async () => {
    const run = start();
    await tick();
    run.emitStdout("prompt: sk-abc");
    run.emitStderr("warning!\n");
    const prompt = run.read();
    run.emitStdout("defghij done");
    run.endStdout();
    await run.finish();
    expect(prompt).toBe("prompt: warning!\n");
    expect(run.read()).toBe("prompt: warning!\n«redacted» done");
  });

  it("handles one-byte UTF-8 reads without changing local bytes", async () => {
    const run = start();
    await tick();
    const input = Buffer.from("🍋 sk-abc\u200bdefghij!\n");
    for (const byte of input) run.emitStdout(Buffer.from([byte]));
    await run.finish();
    expect(run.read()).toBe("🍋 «redacted»!\n");
    expect(Buffer.concat(stdoutSpy.mock.calls.map(([buf]: [Buffer]) => buf))).toEqual(input);
  });

  it("does not replay a partial run across registration or a session change", async () => {
    const run = start();
    run.emitStdout("early sk-abc");
    await tick();
    run.emitStdout("defghij ok\nfirst");
    const id = vi.spyOn(run.bridge, "getSessionId").mockReturnValue("replacement");
    run.emitStdout("second next\n");
    id.mockRestore();
    await run.finish();
    expect(run.read().replaceAll("«redacted»", "")).toBe(" ok\n next\n");
  });

  it("does not finish pre-registration UTF-8 on a new mirror or reveal a concealed suffix", async () => {
    const run = start();
    const bytes = Buffer.from("🍋");
    run.emitStdout(bytes.subarray(0, 1));
    run.emitStderr("Bearer\n");
    await tick();
    for (const byte of bytes.subarray(1)) run.emitStdout(Buffer.from([byte]));
    run.emitStdout(" ok\n");
    run.emitStderr("abcdefghij!\n");
    await run.finish();
    expect(run.read()).toBe(" ok\n«redacted»!\n");
  });

  it("keeps the bearer context even when its prefix was masked, and never flushes on exit alone", async () => {
    const run = start();
    await tick();
    run.emitStdout("x".repeat(80) + "BE");
    run.emitStdout("arer \n");
    run.emitStdout("\t  abcdefghij! sk-abc");
    await run.finish();
    expect(run.read()).toBe("«redacted» \n\t  «redacted»! ");
  });

  it("suppresses continuing opaque runs of arbitrary length, then recovers", async () => {
    const run = start();
    await tick();
    for (let i = 0; i < 40; i++) run.emitStdout("x".repeat(65536));
    run.emitStdout("suffix hello\n");
    await run.finish();
    expect(run.read()).toBe("«redacted» hello\n");
  });
});

describe("spawnVendorBridged — session lifecycle", () => {
  it("registers as surface:cli with the given label/cwd, then mirrors running → ended", async () => {
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/codex", [], {
      cwd: "/projects/x",
      label: "codex",
      bridge,
      childRef,
      spawnImpl: () => fake.child,
    });
    await tick();

    expect(fakeT.registerCalls).toEqual([{ surface: "cli", label: "codex", cwd: "/projects/x" }]);
    expect(fakeT.postCalls).toContainEqual({ type: "status", state: "running" });

    fake.emitExit(0);
    expect(await p).toBe(0);
    expect(fakeT.postCalls).toContainEqual({ type: "status", state: "ended" });
    expect(fakeT.unsubscribed).toBe(true);
  });

  it("a relay that never resolves register() does not block the vendor CLI — child still runs and exits normally", async () => {
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const childRef = makeChildRef();
    const handlers = makeSpawnBridgeHandlers(childRef);
    const neverTransport: RelayTransport = {
      register: () => new Promise(() => {}), // hangs forever
      async postEvent() {},
      subscribeCommands: () => () => {},
    };
    const bridge = new RelayBridge(neverTransport, handlers);
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
    await tick();

    fake.emitExit(0);
    expect(await p).toBe(0); // the child's own exit code, unaffected by the stuck relay
  });

  it("owns the child's exit code verbatim, including a signal-terminated (null) exit", async () => {
    const { childRef, bridge } = setup();
    for (const [given, expected] of [
      [0, 0],
      [2, 2],
      [137, 137],
    ] as const) {
      const fake = fakeBridgedChild();
      const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
      await tick();
      fake.emitExit(given);
      expect(await p).toBe(expected);
    }
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
    await tick();
    fake.emitExit(null, "SIGINT");
    expect(await p).toBe(1);
  });

  it("rejects when the spawn itself errors (binary vanished / not executable)", async () => {
    const { childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
    fake.emitError(new Error("ENOENT"));
    await expect(p).rejects.toThrow("ENOENT");
  });
});

describe("spawnVendorBridged — companion command wiring (via makeSpawnBridgeHandlers)", () => {
  it("a steer command writes newline-terminated straight into the child's stdin", async () => {
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
    await tick(); // let bridge.start() finish subscribing before a command arrives

    fakeT.emitCmd({ type: "steer", message: "check the failing test" });
    await tick();
    expect(fake.stdinWrites).toEqual(["check the failing test\n"]);

    fake.emitExit(0);
    await p;
  });

  it.each([
    ["masked message", "«redacted»"],
    ["masked fragment", "review private-123/«redacted»/file"],
    ["multiple lines", "private-123\n/exit"],
    ["carriage return", "private-123\rnext"],
    ["terminal controls", "private-123\u001b[31m\u0007"],
    ["tab", "private-123\tfile"],
    ["null byte", "private-123\0file"],
    ["delete", "private-123\u007ffile"],
    ["next line", "private-123\u0085next"],
    ["line separator", "private-123\u2028next"],
    ["paragraph separator", "private-123\u2029next"],
    ["unpaired surrogate", "private-123\ud800file"],
  ])("refuses a steer containing %s without forwarding a changed command or echoing it", async (_kind, message) => {
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    childRef.current = fake.child;
    await bridge.start({ surface: "cli", label: "vendor" });
    fakeT.emitCmd({ type: "steer", message });
    await tick();
    expect(fake.stdinWrites).toEqual([]);
    expect(fake.killSignals).toEqual([]);
    expect(fakeT.postCalls.filter((e) => e.type === "audit")).toEqual([
      { type: "audit", summary: "Steer refused. Send one line without redactions or control characters." },
    ]);

    // A refused steer never disables later input. Spaces and Unicode survive intact.
    fakeT.emitCmd({ type: "steer", message: "gözden  geçir 🔎" });
    await tick();
    expect(fake.stdinWrites).toEqual(["gözden  geçir 🔎\n"]);
    await bridge.stop();
  });

  it("a kill command SIGTERMs the child", async () => {
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
    await tick();

    fakeT.emitCmd({ type: "kill" });
    await tick();
    expect(fake.killSignals).toEqual(["SIGTERM"]);

    fake.emitExit(null, "SIGTERM");
    await p;
  });

  it("approve/reject commands are a LOGGED no-op — braavo spawn has no local gate", async () => {
    const ignored: Array<["approve" | "reject", string]> = [];
    const { fakeT, childRef, bridge } = setup((kind, actionId) => ignored.push([kind, actionId]));
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
    await tick();

    fakeT.emitCmd({ type: "approve", actionId: "act_1" });
    fakeT.emitCmd({ type: "reject", actionId: "act_2" });
    await tick();

    expect(ignored).toEqual([
      ["approve", "act_1"],
      ["reject", "act_2"],
    ]);
    // Neither command touches the child at all (no stdin write, no kill).
    expect(fake.stdinWrites).toEqual([]);
    expect(fake.killSignals).toEqual([]);

    fake.emitExit(0);
    await p;
  });

  it("default onIgnored logs a steel note to stderr naming the kind and actionId", async () => {
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const childRef = makeChildRef();
    const handlers = makeSpawnBridgeHandlers(childRef); // default onIgnored
    const fakeT = fakeTransport();
    const bridge = new RelayBridge(fakeT.transport, handlers);
    const fake = fakeBridgedChild();
    const p = spawnVendorBridged("/bin/claude", [], { bridge, childRef, spawnImpl: () => fake.child });
    await tick();

    fakeT.emitCmd({ type: "approve", actionId: "act_abc" });
    await tick();

    expect(
      stderrSpy.mock.calls.some((c: any[]) => String(c[0]).includes("approve") && String(c[0]).includes("act_abc")),
    ).toBe(true);

    fake.emitExit(0);
    await p;
  });
});

describe("BRA-338 — steering through a closing stdin pipe", () => {
  const notice = "Steer delivery could not be confirmed. Check the session.";
  const broken = Object.assign(new Error("synthetic private detail"), { code: "EPIPE" });
  const steer = { type: "steer" as const, message: "private test input" };
  const failure = { type: "audit", summary: notice };

  async function open() {
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const write = vi.fn((_line: string, _callback?: (err?: Error | null) => void) => false);
    const input = Object.assign(new EventEmitter(), { write, writable: true, destroyed: false, writableEnded: false });
    fake.child.stdin = input;
    const result = spawnVendorBridged("synthetic", [], { childRef, bridge, spawnImpl: () => fake.child });
    await tick();
    const audits = () => fakeT.postCalls.filter((e) => e.type === "audit");
    const stop = async () => {
      fake.emitExit(7);
      expect(await result).toBe(7);
    };
    return { fakeT, input, write, audits, stop, fake };
  }

  it("handles the asynchronous write callback and error emitted by a Node writable", async () => {
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const input = new Writable({
      write(_chunk, _encoding, done) {
        queueMicrotask(() => done(broken));
      },
    });
    fake.child.stdin = input;
    const result = spawnVendorBridged("synthetic", [], { childRef, bridge, spawnImpl: () => fake.child });
    try {
      await tick();
      const closed = new Promise<void>((resolve) => input.once("close", resolve));
      fakeT.emitCmd(steer);
      await closed;
      expect(fakeT.postCalls.filter((e) => e.type === "audit")).toEqual([failure]);
    } finally {
      fake.emitExit(0);
      await result;
    }
  });

  it.each(["callback", "event", "close"])(
    "reports a broken write once when %s arrives first and still accepts Stop",
    async (first) => {
      const { fakeT, input, write, audits, stop, fake } = await open();
      try {
        fakeT.emitCmd(steer);
        await tick();
        const callback = write.mock.calls[0][1];
        expect(audits()).toEqual([]);
        if (first === "callback") callback?.(broken);
        if (first === "close") input.emit("close");
        if (first !== "event") expect(audits()).toEqual([failure]);
        expect(() => input.emit("error", broken)).not.toThrow();
        if (first !== "callback") callback?.(broken);
        expect(audits()).toEqual([failure]);
        fakeT.emitCmd(steer);
        expect(write).toHaveBeenCalledOnce();
        expect(audits()).toEqual([failure, failure]);
        fakeT.emitCmd({ type: "kill" });
        expect(fake.killSignals).toEqual(["SIGTERM"]);
      } finally {
        await stop();
      }
    },
  );

  it("refuses a new steer as soon as Stop begins, even before exit or a late EPIPE", async () => {
    const { fakeT, input, write, audits, stop, fake } = await open();
    try {
      fakeT.emitCmd(steer);
      const callback = write.mock.calls[0][1];
      fakeT.emitCmd({ type: "kill" });
      fakeT.emitCmd(steer);
      expect(fake.killSignals).toEqual(["SIGTERM"]);
      expect(write).toHaveBeenCalledOnce();
      callback?.(broken);
      input.emit("error", broken);
      // One uncertain write and one refusal. The Stop notice is separate.
      expect(audits().filter((e) => e.type === "audit" && e.summary === notice)).toEqual([failure, failure]);
    } finally {
      await stop();
    }
  });

  it("handles an error before the first write without inventing a failed instruction", async () => {
    const { fakeT, input, write, audits, stop } = await open();
    try {
      expect(() => input.emit("error", broken)).not.toThrow();
      expect(audits()).toEqual([]);
      fakeT.emitCmd(steer);
      expect(write).not.toHaveBeenCalled();
      expect(audits()).toEqual([failure]);
    } finally {
      await stop();
    }
  });

  it.each([{ writable: false }, { destroyed: true }, { writableEnded: true }])(
    "refuses a closed input %j",
    async (flags) => {
      const { fakeT, input, write, audits, stop } = await open();
      try {
        Object.assign(input, flags);
        fakeT.emitCmd(steer);
        expect(write).not.toHaveBeenCalled();
        expect(audits()).toEqual([failure]);
      } finally {
        await stop();
      }
    },
  );

  it("does not swallow synchronous write failures or echo the error", async () => {
    const { fakeT, write, audits, stop } = await open();
    try {
      write.mockImplementationOnce(() => {
        throw broken;
      });
      fakeT.emitCmd(steer);
      expect(audits()).toEqual([failure]);
    } finally {
      await stop();
    }
  });

  it("admits at most eight pending writes, never replays the ninth and accepts a new one after completion", async () => {
    const { fakeT, write, audits, stop } = await open();
    write.mockReturnValue(true);
    try {
      for (let i = 0; i < 8; i++) fakeT.emitCmd({ ...steer, message: "line " + i });
      expect(write).toHaveBeenCalledTimes(8);
      expect(audits()).toEqual([]);
      fakeT.emitCmd(steer);
      expect(write).toHaveBeenCalledTimes(8);
      expect(audits()).toEqual([failure]);
      write.mock.calls[0][1]?.();
      await tick();
      expect(write).toHaveBeenCalledTimes(8);
      fakeT.emitCmd({ ...steer, message: "next" });
      expect(write).toHaveBeenCalledTimes(9);
      expect(write.mock.calls[8][0]).toBe("next\n");
      for (const [, done] of write.mock.calls.slice(1)) done?.();
    } finally {
      await stop();
    }
    expect(audits()).toEqual([failure]);
  });

  it("refuses new input until a slow Node writable drains without failing the accepted write", async () => {
    const { fakeT, childRef, bridge } = setup();
    const fake = fakeBridgedChild();
    const lines: string[] = [];
    let complete!: () => void;
    const input = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, done) {
        lines.push(chunk.toString());
        complete = done;
      },
    });
    fake.child.stdin = input;
    const result = spawnVendorBridged("synthetic", [], { childRef, bridge, spawnImpl: () => fake.child });
    try {
      await tick();
      fakeT.emitCmd({ ...steer, message: "first" });
      expect(input.writableNeedDrain).toBe(true);
      fakeT.emitCmd(steer);
      expect(fakeT.postCalls.filter((e) => e.type === "audit")).toEqual([failure]);
      complete();
      await tick();
      expect(input.writableNeedDrain).toBe(false);
      fakeT.emitCmd({ ...steer, message: "after drain" });
      complete();
      expect(lines).toEqual(["first\n", "after drain\n"]);
    } finally {
      fake.emitExit(0);
      await result;
      input.destroy();
    }
    expect(fakeT.postCalls.filter((e) => e.type === "audit")).toEqual([failure]);
  });

  it("does not confuse backpressure with failure and reports only unfinished writes at exit", async () => {
    const { fakeT, input, write, audits, stop } = await open();
    fakeT.emitCmd(steer);
    fakeT.emitCmd(steer);
    write.mock.calls[0][1]?.(null);
    const before = audits();
    await stop();
    expect(before).toEqual([]);
    expect(audits()).toEqual([failure]);
    expect(() => input.emit("error", broken)).not.toThrow();
    write.mock.calls[1][1]?.(broken);
    expect(audits()).toEqual([failure]);
    expect(input.listenerCount("error")).toBe(1);
  });
});
