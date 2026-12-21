import { expect, it, vi } from "vitest";
import { assessLocal } from "../model-fit";

const host = "http://localhost:11434";
const gib = 2 ** 30;
const sizes = new Map([
  ["big", 8 * gib],
  ["small", gib],
  ["medium", 2 * gib],
  ["bad", -1],
]);
const request = vi.fn(async () => Response.json({ capabilities: ["completion"] }));

it("prefers the most RAM headroom independent of inventory order", async () => {
  for (const list of [
    ["big", "medium", "small"],
    ["small", "medium", "big"],
  ]) {
    const check = await assessLocal(host, list, sizes, 3 * gib, request);
    expect(check.recommended).toBe("small");
    expect(check.rows.find((r) => r.model === "big")?.fit).toBe("insufficient");
  }
});

it("does not probe unknown sizes, remote hosts or insufficient memory", async () => {
  request.mockClear();
  for (const [url, free] of [
    [host, NaN],
    [host, 0],
    ["https://localhost.example", 8 * gib],
  ] as const) {
    expect((await assessLocal(url, ["small", "bad", "missing"], sizes, free, request)).recommended).toBeUndefined();
  }
  expect(request).not.toHaveBeenCalled();
});

it.each([
  [{ capabilities: ["embedding"] }, "no-completion"],
  [{ capabilities: ["completion", null] }, "unknown"],
  [{ capabilities: ["completion"], remote_model: "cloud" }, "unknown"],
  [{}, "unknown"],
] as const)("requires affirmative local evidence %j", async (body, fit) => {
  const result = await assessLocal(host, ["small"], sizes, 2 * gib, async () => Response.json(body));
  expect(result.rows[0].fit).toBe(fit);
  expect(result.recommended).toBeUndefined();
});
