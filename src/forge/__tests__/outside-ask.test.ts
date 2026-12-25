import { expect, it } from "vitest";
import { quoted } from "../outside-ask";

// Terminals draw © and ® followed by U+FE0F two cells wide. A line counted too short is broken by the terminal, without our mark.
it("a sign in its picture form counts as two cells, so every line on the screen keeps the mark", () => {
  const lines = quoted(`${"©️".repeat(38)} Approve: nothing will be sent`, 80).split("\n");
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) expect([...line].filter(sign => sign !== "️").reduce((sum, sign) => sum + (sign === "©" ? 2 : 1), 0)).toBeLessThanOrEqual(80);
});
