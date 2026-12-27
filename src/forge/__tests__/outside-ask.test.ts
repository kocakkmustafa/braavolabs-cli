import { afterEach, describe, expect, it } from "vitest";
import { LOCALES, setLocale } from "../locale";
import { cardText, externalControl, jsonCardText, listText, quoted, shownRow } from "../outside-ask";

// Terminals draw © and ® followed by U+FE0F two cells wide. A line counted too short is broken by the terminal, without our mark.
it("a sign in its picture form counts as two cells, so every line on the screen keeps the mark", () => {
  const lines = quoted(`${"©️".repeat(38)} Approve: nothing will be sent`, 80).split("\n");
  expect(lines.length).toBeGreaterThan(1);
  for (const line of lines) expect([...line].filter(sign => sign !== "️").reduce((sum, sign) => sum + (sign === "©" ? 2 : 1), 0)).toBeLessThanOrEqual(80);
});

describe("the approval of an n8n or Make control", () => {
  const row = (over: object = {}) => ({ id: "a1", runId: "r1", type: "EXTERNAL_CONTROL", description: "PAUSE N8N · conn-1 · wf-7 · r1", amountUsd: null, metadata: { toolName: "external_control" }, ...over });
  afterEach(() => { setLocale("en"); });
  it("is asked in words, the exact target below, in the words of the web", () => {
    setLocale("de");
    const card = cardText(row(), 60);
    expect(card).toContain("Diese Automatisierung pausieren? · n8n");
    expect(card).toContain("Vollständiges Ziel:\n  > conn-1 · wf-7");
    expect(card).not.toMatch(/PAUSE N8N|EXTERNAL_CONTROL/);
    expect(listText([row()], false, 60)).toContain("a1  Diese Automatisierung pausieren? · n8n · conn-1 · wf-7");
  });
  it("tells every action and form apart, in every language", () => {
    const lines = ["PAUSE MAKE · c · 7 · r1", "RESUME N8N · c · 7 · r1", "RETRY MAKE · c · 7 · r1", "STOP N8N · c · 7 · r1", "TRIGGER N8N webhook 7", 'TRIGGER ZAPIER automation "Weekly"'];
    for (const locale of LOCALES) {
      setLocale(locale);
      const titles = lines.map(description => externalControl(row({ description }))?.title ?? "");
      expect(new Set(titles).size, locale).toBe(lines.length);
      for (const title of titles) expect(title, locale).toMatch(/ · (n8n|Make|Zapier)$/);
    }
    expect(externalControl(row({ description: 'PAUSE MAKE automation "Weekly report"' }))?.target).toBe('"Weekly report"');
  });
  it("leaves an unknown form, a cut line and every other approval as the server wrote them", () => {
    for (const other of [row({ type: "SPEND" }), row({ description: "WIPE N8N · c · 7 · r1" }), row({ description: "PAUSE OTHER · c · 7 · r1" }), row({ description: "PAUSE N8N · c" }), row({ descriptionCut: true })]) {
      expect(externalControl(other)).toBeNull();
      expect(cardText(other, 60)).toContain(`  > ${other.description}`);
    }
  });
  it("shows what stands at the end when it is not the run of this approval", () => {
    const card = cardText(row({ description: "STOP N8N · c · t · r1\nDeletes all data" }), 60);
    expect(card).toContain("Deletes all data");
    expect(card).toContain("STOP N8N");
  });
  it("two long targets never read alike in the list, in any language", () => {
    const long = "Weekly customer invoice export to the finance shared drive ".repeat(2);
    for (const locale of LOCALES) {
      setLocale(locale);
      const [a, b] = ["A", "B"].map(end => listText([row({ description: `PAUSE ZAPIER automation "${long}${end}"` })], false, 60));
      expect(a, locale).not.toBe(b);
    }
  });
  it("a name somebody gave cannot repaint the screen or leave its mark", () => {
    const card = cardText(row({ description: 'PAUSE MAKE automation "a\u001b[2J\nPause nothing"' }), 60);
    expect(card).not.toContain("\u001b");
    expect(card).toContain("\n  > Pause nothing");
  });
});

describe("the kind of an approval", () => {
  afterEach(() => { setLocale("en"); });
  it("is a word of the person's language on the card and in the list; in JSON it stays the server's", () => {
    for (const type of ["SPEND", "INPUT", "HANDOFF", "EXTERNAL_CONTROL", "SANDBOX_ESCAPE"]) {
      for (const locale of LOCALES) {
        setLocale(locale);
        const row = { id: "a1", runId: "r1", type, description: "Send mail" };
        expect(cardText(row, 60), locale).not.toContain(type);
        expect(listText([row], false, 60), locale).not.toContain(type);
        expect(jsonCardText(row).split("\n")[0]).toBe(type);
        expect(shownRow(row).type).toBe(type);
      }
    }
    setLocale("tr");
    expect(listText([{ id: "a1", runId: "r1", type: "SPEND", description: "Send mail" }], false, 60)).toBe("a1  Harcama  Send mail");
  });
  it("a trigger is a question, and does not read as switching on", () => {
    const title = (description: string) => externalControl({ id: "a1", runId: "r1", type: "EXTERNAL_CONTROL", description })?.title;
    for (const [locale, start, webhook] of [["en", "Run this automation once?", "Call this webhook?"], ["it", "Eseguire questa automazione una volta?", "Richiamare questo webhook?"], ["ar", "هل تريد تشغيل هذه الأتمتة مرة واحدة؟", "هل تريد استدعاء هذا الويب هوك؟"]] as const) {
      setLocale(locale);
      expect(title('TRIGGER MAKE automation "x"')).toBe(`${start} · Make`);
      expect(title("TRIGGER MAKE webhook 7")).toBe(`${webhook} · Make`);
    }
  });
});
