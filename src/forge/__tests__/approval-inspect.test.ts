import { describe, expect, it } from "vitest";
import { inspectHint, preview, renderInspection } from "../approval-inspect";

const id = "ap_1234abcd";
const command = "left".repeat(500) + " middle " + "right".repeat(500) + "\n\x1b\u202e\u200b\\n";
describe("local approval inspection", () => {
  it("shows every part of a shell command while making control characters visible", () => {
    const out = renderInspection({ id, command }, false);
    expect(out).toContain("left".repeat(500) + " middle " + "right".repeat(500));
    expect(out).toContain("\\u000a\\u001b\\u202e\\u200b\\\\n");
    expect(out.split("\n")).toHaveLength(2);
    expect(preview(command)).toHaveLength(80);
    expect(preview(command)).toMatch(/…$/);
    expect(preview("a\x1bb")).toBe("a\\u001bb");
  });

  it("shows empty, quoted and space-containing args as separate values", () => {
    expect(renderInspection({ id, command: ["", "a b", '"', "雪"] }, false).split("\n")).toEqual([
      id,
      'argv[0] = ""',
      'argv[1] = "a b"',
      'argv[2] = "\\""',
      'argv[3] = "雪"',
    ]);
  });

  it("retains the full command in machine output without printing terminal controls", () => {
    const data = { id, command: ["", "a b", "😀", command] };
    const rendered = renderInspection(data, true);
    expect(rendered).not.toMatch(/[\x1b\u200b\u202e]/);
    expect(JSON.parse(rendered)).toEqual(data);
  });

  it("only interpolates an approval identifier into a copyable hint", () => {
    expect(inspectHint(id, "co_1")).toBe("braavo company approvals show " + id + " --company co_1");
    expect(inspectHint(id, "co_1; bad")).toBe("braavo company approvals show " + id);
    expect(inspectHint("ap_1234abcd\nfoo")).toBe("braavo company approvals show <id>");
  });
});
