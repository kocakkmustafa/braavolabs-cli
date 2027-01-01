import { expect, it, vi } from "vitest";

const table = vi.hoisted(() => [] as import("../tool-call-table").ToolCallRun[]);
vi.mock("../tool-call-table", () => ({ TOOL_CALL_TABLE: table }));

import { listOllamaModels } from "../local";
import { toolCallResult } from "../model-fit";

const digest = "a".repeat(64);
const run = (model: string, result: "passed" | "failed") =>
  ({ model, digest, runtime: "0.0.0", testedOn: "2027-01-01", result });

it("holds a result only for the same name and the same digest", () => {
  expect(toolCallResult("tiny:v1", digest)).toBeUndefined();
  table.push(run("tiny:v1", "passed"), run("other:v1", "failed"));
  expect(toolCallResult("tiny:v1", digest)).toBe("passed");
  expect(toolCallResult("tiny:v1", "sha256:" + digest)).toBe("passed");
  expect(toolCallResult("other:v1", digest)).toBe("failed");
  expect(toolCallResult("tiny:v2", digest)).toBeUndefined();
  expect(toolCallResult("tiny:v1", "b".repeat(64))).toBeUndefined();
  expect(toolCallResult("tiny:v1", undefined)).toBeUndefined();
});

it("reports the digest of each installed model that has one", async () => {
  const digests = new Map<string, string>();
  const models = [{ name: "tiny:v1", digest }, { name: "bare" }, { name: "odd", digest: 7 }];
  expect(await listOllamaModels("http://localhost:11434", { digests, fetchImpl: async () => Response.json({ models }) }))
    .toEqual(["tiny:v1", "bare", "odd"]);
  expect([...digests]).toEqual([["tiny:v1", digest]]);
});

it("ships no row that was not run", async () => {
  const { TOOL_CALL_TABLE } = await vi.importActual<typeof import("../tool-call-table")>("../tool-call-table");
  expect(TOOL_CALL_TABLE).toEqual([]);
});
