import { afterEach, describe, expect, it } from "vitest";
import { LOCALES, setLocale, t } from "../locale";
import { cardText, listText, shownRow } from "../outside-ask";
import { pauseRows } from "../locale-pause";
import { pauseReason, pauseReasons } from "../pause-reason";

afterEach(() => { setLocale("en"); });
const paused = (waitingFor: unknown) => ({ id: "r", status: "PAUSED", waitingFor });

describe("why a run is paused", () => {
  it("names the milestone it waits for", () => {
    expect(pauseReason(paused({ kind: "milestone", name: "Draft ready" }))).toBe("Paused: waits for an independent check of a milestone: Draft ready");
    for (const name of [null, undefined, "  ", 7]) {
      expect(pauseReason(paused({ kind: "milestone", name }))).toBe("Paused: waits for an independent check of a milestone.");
    }
  });
  it("shows the server's words for a reason it does not know", () => {
    expect(pauseReason(paused({ kind: "quota", text: "Daily quota" }))).toBe("Paused. The server gives a reason this version does not know: Daily quota");
    expect(pauseReason(paused({ kind: "quota", name: "Plan B" }))).toContain(": Plan B");
    expect(pauseReason(paused({ kind: "quota" }))).toContain(": quota");
  });
  it("keeps the server's words on one line that cannot repaint the screen", () => {
    const why = pauseReason(paused({ kind: "milestone", name: `a\nb\u001b[2J\u202e${"x".repeat(400)}` }))!;
    expect(why).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
    expect(why).toContain("a b");
    expect(why.length).toBeLessThan(250);
  });
  it("says nothing for another status or no reason", () => {
    for (const run of [null, {}, paused(undefined), paused(null), paused("milestone"), paused({}), { status: "RUNNING", waitingFor: { kind: "milestone" } }]) {
      expect(pauseReason(run)).toBeNull();
    }
  });
  it("reads only the paused rows of a list and keeps the others when one cannot be read", async () => {
    const rows = [{ id: "a", status: "PAUSED" }, { id: "b", status: "RUNNING" }, { id: "c", status: "PAUSED" }, { status: "PAUSED" }];
    const asked: string[] = [];
    const found = await pauseReasons(rows, async id => {
      asked.push(id);
      if (id === "c") throw new Error("offline");
      return paused({ kind: "milestone", name: id });
    });
    expect(asked).toEqual(["a", "c"]);
    expect([...found]).toEqual([[rows[0], "Paused: waits for an independent check of a milestone: a"]]);
  });
});

describe("why a question is asked again", () => {
  const row = (over: object = {}) => ({ id: "a1", runId: "r1", type: "SPEND", description: "Send the offer", amountUsd: 2, askedAgain: "approver_right_lost", ...over });
  const again = "This was approved before, but the person, or the device they used, may no longer approve here. Nothing was done, so it is asked again.";

  it("is said on the card and in the list, before the question's own words", () => {
    for (const text of [cardText(row()), listText([row()], false, 80)]) expect(text).toContain(again);
    expect(cardText(row()).indexOf(again)).toBeLessThan(cardText(row()).indexOf("Send the offer"));
    expect(shownRow(row()).askedAgain).toBe("approver_right_lost");
  });
  it("is said above the words of an outside program", () => {
    const ask = row({ type: "OUTSIDE_ASK", outsideAsk: { program: "p", platform: "N8N", text: "go" } });
    const card = cardText(ask);
    expect(card).toContain(again);
    expect(card.indexOf(again)).toBeLessThan(card.indexOf("> go"));
    expect(listText([ask], false, 80)).toContain(again);
  });
  it("shows the server's word for a reason it does not know", () => {
    expect(cardText(row({ askedAgain: "price_moved" }))).toContain("This is asked again. The server gives a reason this version does not know: price_moved");
  });
  it("is not said of a first question", () => {
    for (const askedAgain of [undefined, null, "", true, 1]) {
      expect(cardText(row({ askedAgain }))).not.toMatch(/asked again/);
      expect(shownRow(row({ askedAgain }))).not.toHaveProperty("askedAgain");
    }
  });
});

it("has its own sentence for each reason in every language", () => {
  for (const locale of LOCALES) {
    setLocale(locale);
    for (const [key] of pauseRows) {
      const said = t(key!, "Z");
      expect(said.trim(), locale).not.toBe("");
      if (locale !== "en") expect(said, `${locale}: ${key}`).not.toBe(key!.replace("{0}", "Z"));
      expect(said.includes("Z"), `${locale}: ${key}`).toBe(key!.includes("{0}"));
    }
  }
});
