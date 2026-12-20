import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareRuns } from "../compare-runs";
import { turnJournal } from "../turn-rewind";

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

const setup = () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ek208-")));
  homes.push(home);
  const folder = join(home, "checkpoints");
  for (const [side, id] of [["left", "alpha"], ["right", "beta"]]) {
    const root = realpathSync(mkdirSync(join(home, side), { recursive: true })!);
    turnJournal(root, folder, id).apply({ path: "f", before: null, after: side, diff: "" });
  }
  return { folder, left: join(home, "left"), right: join(home, "right") };
};
const record = (runId: string, cost: string | null) => ({ version: "run-account.v1", runId, taskId: "t1",
  calls: [{ callId: "c1", provider: "anthropic", model: "m1", state: "settled", inputTokens: 1, outputTokens: 1, costMicros: cost }] });

describe("compareRuns accounting argument", () => {
  it("is unchanged without accounting", () => {
    const s = setup();
    expect(compareRuns(s.folder, "alpha", s.left, "beta", s.right)).not.toHaveProperty("accounting");
  });

  it("binds task, model and exact cost when both records are valid", () => {
    const s = setup();
    const r = compareRuns(s.folder, "alpha", s.left, "beta", s.right, { left: record("alpha", "30"), right: record("beta", "50") }) as any;
    expect(r.accounting).toMatchObject({ sameTask: true, sameModels: true, costDeltaMicroUsd: "20" });
  });

  it("keeps an unknown cost unknown and refuses a record for another run", () => {
    const s = setup();
    const r = compareRuns(s.folder, "alpha", s.left, "beta", s.right, { left: record("alpha", null), right: record("alpha", "50") }) as any;
    expect(r.accounting.left.costMicroUsd).toBeNull();
    expect(r.accounting.right).toBeNull();
    expect(r.accounting.costDeltaMicroUsd).toBeNull();
    expect(r.accounting.sameTask).toBeNull();
  });
});
