import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlRequest, listRuns, RunTurns, serveRunControl } from "../spawn-turns";

// MOB-07 review fixes: unconfirmed writes, queue bound, control channel hardening, record shape checks.
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "br-"));
  dirs.push(d);
  return d;
};

describe("RunTurns robustness", () => {
  it("records an unconfirmed write as write_failed without opening a turn, and keeps later steers moving", async () => {
    const t = new RunTurns({ program: "claude", dir: null, writeTimeoutMs: 30 });
    let hang = true;
    t.bind({
      deliver: () => (hang ? new Promise(() => undefined) : Promise.resolve("written")),
      stop: () => "signalled",
    });
    t.launch();
    const r = await t.steer("stuck");
    expect(r.outcome).toBe("write_failed");
    expect(t.operations.at(-1)!.detail).toContain("may still be written");
    expect(t.snapshot().turns).toHaveLength(1);
    hang = false;
    expect((await t.steer("next")).outcome).toBe("written");
  });

  it("refuses steers as busy once too many wait behind an unconfirmed write", async () => {
    const t = new RunTurns({ program: "claude", dir: null, writeTimeoutMs: 200 });
    t.bind({ deliver: () => new Promise(() => undefined), stop: () => "signalled" });
    t.launch();
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => t.steer(`m${i}`)));
    expect(results.filter((r) => r.outcome === "refused_busy")).toHaveLength(2);
  });

  it("rejects a run id that is not run_<16 hex>", () => {
    expect(() => new RunTurns({ program: "claude", dir: null, runId: "../evil" })).toThrow();
  });

  it("listRuns skips records of the wrong shape", () => {
    const dir = tmp();
    writeFileSync(join(dir, "run_0123456789abcdef.json"), "null");
    writeFileSync(join(dir, "run_fedcba9876543210.json"), JSON.stringify({ runId: "run_fedcba9876543210" }));
    expect(listRuns(dir)).toEqual([]);
  });
});

describe("control channel", () => {
  async function serve() {
    const dir = tmp();
    const t = new RunTurns({ program: "claude", dir });
    const writes: string[] = [];
    t.bind({
      deliver: async (m) => {
        writes.push(m);
        return "written";
      },
      stop: () => "signalled",
    });
    t.launch();
    const c = await serveRunControl(t, dir);
    return { t, writes, c, dir };
  }
  const raw = (address: string, line: string) =>
    new Promise<string>((resolve) => {
      const s = createConnection(address);
      let out = "";
      s.on("connect", () => s.write(line));
      s.on("data", (d) => {
        out += d;
      });
      s.on("close", () => resolve(out));
      s.on("error", () => resolve(out));
    });

  it("is owner-only and answers status for its own run only", async () => {
    const { t, c, dir } = await serve();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(c.address).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, `${t.runId}.jsonl`)).mode & 0o777).toBe(0o600);
    expect(await controlRequest(c.address, { op: "status", runId: t.runId })).toMatchObject({
      ok: true,
      run: { runId: t.runId },
    });
    expect(await controlRequest(c.address, { op: "status", runId: "run_0000000000000000" })).toMatchObject({
      ok: false,
    });
    c.close();
  });

  it("refuses non-JSON, a request without a run id, an unknown op and an oversized line", async () => {
    const { c } = await serve();
    expect(await raw(c.address, "nope\n")).toContain("refused_invalid");
    expect(await raw(c.address, '{"op":"stop"}\n')).toContain("runId required");
    expect(await raw(c.address, '{"op":"fly","runId":"run_0000000000000000"}\n')).toContain("unknown op");
    expect(await raw(c.address, "x".repeat(20_000))).toBe("");
    c.close();
  });

  it("serves one request per connection: a second request on the same connection is not run", async () => {
    const { t, writes, c } = await serve();
    const body = JSON.stringify({ op: "steer", runId: t.runId, message: "once" });
    await raw(c.address, `${body}\n${body}\n`);
    await new Promise((r) => setTimeout(r, 100));
    expect(writes).toEqual(["once"]);
    c.close();
  });
});
