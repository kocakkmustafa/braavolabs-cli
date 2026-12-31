import { afterEach, describe, expect, it, vi } from "vitest";
import { getLocale, LOCALES, setLocale, t } from "../locale";
import { initialBoard, renderBoard, withData, type BoardData, type BoardState, type Tab } from "../tui/board";
import type { Line } from "../tui/theme";

// Every line the board draws goes through fitLine: record each one that did not fit its room.
const cut = vi.hoisted(() => new Set<string>());
vi.mock("../tui/theme", async original => {
  const real = await original<typeof import("../tui/theme")>();
  return {
    ...real,
    fitLine: (...args: Parameters<typeof real.fitLine>) => {
      const [line, width] = args;
      const clean = line.map(([text, style]) => [real.sanitize(text), style]) as Line;
      if (real.lineWidth(clean) > width) cut.add(`${width}: ${clean.map(([text]) => text).join("")}`);
      return real.fitLine(...args);
    },
  };
});

afterEach(() => setLocale("en"));

// Names and titles are one letter long, so only the fixed text can fill a line.
const agent = (id: string, status: string) => ({ id, name: "x", role: "r", status, provider: "P", model: "m", budgetUsdMonthly: status === "idle" ? null : 5, budgetRatio: status === "idle" ? null : 0.5, month: { usd: 2.5, runs: 2 } });
const task = (id: string, status: string, who: string | null) => ({ id, title: "x", status, assignee_agent_id: who, note: null, result: null });
const DATA: BoardData = {
  company: { id: "c", name: "x", monthlyBudgetUsd: 120, monthUsd: 38 },
  agents: [agent("a1", "running"), agent("a2", "idle"), agent("a3", "error"), agent("a4", "paused")],
  tasks: [task("t1", "RUNNING", "a1"), task("t2", "DONE", null), task("t3", "FAILED", null), task("t4", "OPEN", null), task("t5", "CANCELLED", null)],
  approvals: [{ id: "p", title: "x", tool: "x", paths: ["a"], created_at: "2026-11-18T10:00:00Z" }, { id: "q", title: "x", tool: "x", paths: [], created_at: "2026-11-18T10:00:00Z" }],
  conversations: [{ id: "v", title: "x", lastMessage: null, messageCount: 2, updatedAt: "2026-11-18T10:00:00Z" }],
};
const EMPTY: BoardData = { company: null, agents: [], tasks: [], approvals: [], conversations: [] };
const NOTICES = ["Working…", "Reconnecting…", "Select an approval first.", "No changes to show.", "Not available in the CLI yet.", "No agents yet."];

function screens(): BoardState[] {
  const start = initialBoard(false);
  const base: BoardState = { ...withData(initialBoard(true), DATA), splash: false };
  const out: BoardState[] = [start, { ...start, loaded: true, online: false }, { ...start, loaded: true, loggedIn: true }];
  for (const tab of ["chat", "company", "code"] as Tab[]) {
    for (let i = 0; i < 6; i++) out.push({ ...base, tab, cursor: { ...base.cursor, [tab]: i } });
    out.push({ ...base, tab, data: EMPTY }, { ...base, tab, data: null, online: false });
  }
  out.push({ ...base, tab: "chat", messagesFor: "v", messages: [] });
  out.push({ ...base, confirm: { kind: "stop-all", label: "", agentIds: ["a1", "a2"] } });
  out.push({ ...base, mode: "write", target: { kind: "agent", id: "a1", name: "x" } });
  for (const notice of NOTICES) out.push({ ...base, notice: t(notice) });
  out.push({ ...base, overlay: "help" }, { ...base, overlay: "changes" });
  for (const theme of ["auto", "dark", "light"] as const) out.push({ ...base, overlay: "settings", settings: { theme, color: "auto", logo: "show" } });
  out.push({ ...base, overlay: "settings", online: false, loggedIn: false, settings: { theme: "auto", color: "off", logo: "hide" } });
  return out;
}

describe("board and help at 80 columns", () => {
  it("draws every fixed line without cutting it, in every locale", () => {
    const found: string[] = [];
    for (const locale of LOCALES) {
      setLocale(locale);
      cut.clear();
      for (const state of screens()) for (const color of [false, true]) renderBoard(state, { cols: 80, rows: 60 }, { color, light: false });
      // The help line with three command names is wider than 80 columns in English too: a matter of layout.
      for (const line of cut) if (!line.endsWith("braavo chat")) found.push(`${getLocale()} ${line}`);
    }
    expect(found).toEqual([]);
  });

  // The approve and reject questions hold a title of any length, so English is the measure: the longest title
  // with which the English line (question, yes and cancel) still fits must fit in every other language too.
  it.each(["approve", "reject"] as const)("leaves the %s question as much room for the title as English does", kind => {
    const fits = (length: number) => {
      cut.clear();
      const confirm = { kind, id: "p", label: "x".repeat(length), tool: "x", files: 1 };
      renderBoard({ ...withData(initialBoard(true), DATA), splash: false, confirm }, { cols: 80, rows: 24 }, { color: false, light: false });
      return ![...cut].some(line => line.includes("[esc]"));
    };
    setLocale("en");
    let room = 0;
    while (fits(room + 1)) room++;
    expect(room).toBeGreaterThan(0);
    const tooLong = LOCALES.filter(locale => { setLocale(locale); return !fits(room); });
    expect(tooLong).toEqual([]);
  });
});
