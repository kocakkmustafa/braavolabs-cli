import { afterEach, describe, expect, it, vi } from "vitest";
import { getLocale, LOCALES, setLocale, t } from "../locale";
import { initialBoard, renderBoard, withData, type BoardData, type BoardState, type Tab } from "../tui/board";
import { sanitize, type Line } from "../tui/theme";
import { terminalWidth } from "../terminal-text";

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
const plain = (line: string) => line.replace(/\u001b\[[0-9;]*m/g, "");
const real = (text: string) => sanitize(text);
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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
      for (const line of cut) found.push(`${getLocale()} ${line}`);
    }
    expect(found).toEqual([]);
  });

  // The approve and reject questions hold a title of any length: the title gives way, the rest of the question
  // and both keys stay whole.
  it.each(["approve", "reject"] as const)("keeps yes and cancel of the %s question with a long title, in every locale", kind => {
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const title of ["x".repeat(80), "長".repeat(80)]) for (const color of [false, true]) {
        const confirm = { kind, id: "p", label: title, tool: "y".repeat(30), files: 1234 };
        const screen = renderBoard({ ...withData(initialBoard(true), DATA), splash: false, confirm }, { cols: 80, rows: 24 }, { color, light: false }).map(plain);
        expect(screen).toHaveLength(24);
        const [question, keys] = screen.slice(-3, -1).map(line => line.trimEnd());
        const asked = t(kind === "approve" ? "Approve: {0}?" : "Reject: {0}?", "\u0000").split("\u0000").map(real);
        expect(question, locale).toMatch(new RegExp(`^◆ ${escape(asked[0]!)}[x長]+…${escape(asked[1]!)}$`));
        expect(keys, locale).toContain(real(t("Tool {0} · {1} files", confirm.tool, confirm.files)));
        const enter = color ? " ⏎ " : "[⏎]", esc = color ? " esc " : "[esc]";
        expect(keys, locale).toContain(`${enter} ${t("yes")}  ${esc} ${t("cancel")}`);
        for (const line of [question!, keys!]) expect(terminalWidth(line), `${locale} ${line}`).toBeLessThanOrEqual(80);
        // The title keeps the larger part of the line, so that it can still be told apart.
        expect(terminalWidth(question!.match(/[x長]+/)![0]), locale).toBeGreaterThanOrEqual(50);
      }
    }
  });

  it("shortens a long tool name so that both keys stay whole, in every locale", () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const confirm = { kind: "approve" as const, id: "p", label: "x", tool: "長".repeat(30), files: 1234 };
      const screen = renderBoard({ ...withData(initialBoard(true), DATA), splash: false, confirm }, { cols: 80, rows: 24 }, { color: false, light: false });
      const keys = screen.at(-2)!.trimEnd();
      expect(keys, locale).toMatch(/長+…/);
      expect(keys.endsWith(`[⏎] ${t("yes")}  [esc] ${t("cancel")}`), `${locale} ${keys}`).toBe(true);
      expect(terminalWidth(keys), locale).toBeLessThanOrEqual(80);
    }
  });

  it("keeps the keys of the stop-all question whole on a narrow screen, in every locale", () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      const confirm = { kind: "stop-all" as const, label: "", agentIds: ["a1", "a2"] };
      for (const cols of [80, 40]) {
        const screen = renderBoard({ ...withData(initialBoard(true), DATA), splash: false, confirm }, { cols, rows: 24 }, { color: false, light: false }).join("\n");
        expect(screen, `${locale} ${cols}`).toContain(`[⏎] ${t("yes")}  [esc] ${t("cancel")}`);
        expect(screen, `${locale} ${cols}`).toContain(real(t("Pause {0} agents?", 2)));
      }
    }
  });

  it("names the three commands of the help screen whole, in every locale", () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const cols of [80, 62, 61, 60, 48, 40]) {
        const screen = renderBoard({ ...withData(initialBoard(true), DATA), splash: false, overlay: "help" }, { cols, rows: 24 }, { color: false, light: false });
        // A terminal of 24 rows draws no 25th line: the last sentence has to be among them.
        expect(screen.length, `${locale} ${cols}`).toBeLessThanOrEqual(24);
        expect(screen.at(-1), `${locale} ${cols}`).toContain(real(t("Irreversible keys ask once more: ⏎ confirms, anything else cancels.")).slice(0, 12));
        for (const command of ["braavo company show", "braavo company approvals", "braavo chat"]) expect(screen.some(line => line.includes(command)), `${locale} ${cols} ${command}`).toBe(true);
        expect(screen.join("\n"), `${locale} ${cols}`).toContain(real(t("From the command line")));
      }
    }
  });
});
