import { describe, expect, it } from "vitest";
import { isProtectedIn, isProtectedPath } from "../protected-paths.js";

describe("protected paths: agent config", () => {
  it("protects .claude and .cursor directories, any case, nested", () => {
    for (const p of [".claude/settings.json", ".CLAUDE/hooks/x.sh", "a/b/.cursor/rules/r.mdc", ".Cursor/mcp.json", ".claude"]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
  });

  it("protects .mcp.json at any depth and case", () => {
    for (const p of [".mcp.json", "pkg/.MCP.JSON", "a/b/.mcp.json"]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
  });

  it("does not protect look-alikes", () => {
    for (const p of ["..claude/x", "..foo", ".claudex/x", "claude/x", ".cursorrules-notes/x", "mcp.json", ".mcp.json.bak", "src/.mcp.jsonl"]) {
      expect(isProtectedPath(p), p).toBe(false);
    }
  });

  it("isProtectedIn applies the same rule under a root", () => {
    expect(isProtectedIn("/proj", ".claude/settings.json")).toBe(true);
    expect(isProtectedIn("/proj", "sub/.mcp.json")).toBe(true);
    expect(isProtectedIn("/proj", "..foo")).toBe(false);
  });
});
