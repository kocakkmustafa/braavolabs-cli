import { afterEach, describe, expect, it } from "vitest";
import { LOCALES, setLocale } from "../locale";
import { terminalWidth } from "../terminal-text";
import { initialBoard, renderBoard, type BoardState } from "../tui/board";

afterEach(() => { setLocale("en"); });
const typing = (input: string, name = "Ada"): BoardState =>
  ({ ...initialBoard(true), splash: false, loaded: true, mode: "write", input, target: { kind: "agent", id: "a", name } });
/** The line being typed is the one above the key hints. */
const line = (state: BoardState, cols = 80, color = false) =>
  renderBoard(state, { cols, rows: 24 }, { color, light: false }).at(-2)!.replace(/\u001b\[[0-9;]*m/g, "").trimEnd();
const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");

describe("the line being typed on the board", () => {
  it("stays whole while it fits", () => {
    expect(line(typing("send the offer"))).toBe("To Ada › send the offer▌");
    const full = "a".repeat(80 - "To Ada › ▌".length);
    expect(line(typing(full))).toBe(`To Ada › ${full}▌`);
  });
  it("keeps its newest words and the cursor when it is longer than the screen", () => {
    for (const color of [false, true]) {
      const shown = line(typing(words), 80, color);
      expect(terminalWidth(shown)).toBe(80);
      expect(shown.startsWith("To Ada › …")).toBe(true);
      expect(shown.endsWith("word58 word59▌")).toBe(true);
    }
    expect(line(typing(`${"a".repeat(80 - "To Ada › ▌".length)}z`))).toMatch(/› …a+z▌$/);
  });
  it("fits wide signs, whole ones only", () => {
    for (const sign of ["漢", "👍", "e\u0301", "한"]) {
      for (const cols of [79, 80]) {
        const shown = line(typing(`${sign.repeat(100)}end`), cols);
        expect(terminalWidth(shown)).toBeLessThanOrEqual(cols);
        expect(terminalWidth(shown)).toBeGreaterThanOrEqual(cols - 1);
        expect(shown).toContain(`…${sign}`);
        expect(shown.endsWith(`${sign}end▌`)).toBe(true);
      }
    }
  });
  it("measures what is drawn, not the signs that are left out", () => {
    const shown = line(typing(`${"a\u202e".repeat(100)}end`));
    expect(shown).toMatch(/› …a+end▌$/);
    expect(terminalWidth(shown)).toBe(80);
  });
  it("measures a joined sign as the parts that are drawn", () => {
    const shown = line(typing(`${"👨\u200d👩".repeat(60)}end`));
    expect(shown.endsWith("end▌")).toBe(true);
    expect(terminalWidth(shown)).toBeLessThanOrEqual(80);
  });
  it("shortens a long name before it leaves it out", () => {
    expect(line(typing(words, "N".repeat(30)), 40)).toMatch(/^To N+… › …/);
  });
  it("shows the newest words and the cursor in every language and on a narrow screen with a long name", () => {
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const cols of [20, 30, 40, 80]) {
        for (const name of ["Ada", "N".repeat(30), "名".repeat(30)]) {
          const shown = line(typing(`${words} last`, name), cols);
          expect(shown.endsWith("last▌"), `${locale} ${cols} ${name}: ${shown}`).toBe(true);
          expect(terminalWidth(shown), `${locale} ${cols}`).toBeLessThanOrEqual(cols);
        }
      }
    }
  });
  it("keeps a long name whole where there is room", () => {
    expect(line(typing(words, "N".repeat(30)))).toContain(`To ${"N".repeat(30)} › …`);
  });
});
