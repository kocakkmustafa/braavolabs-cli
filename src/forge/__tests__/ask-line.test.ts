import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { askLine } from "../owner-prompt";

function ask() {
  const input = new PassThrough(), output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  // A terminal: Ctrl-C arrives as a key, as in the raw mode of a real one.
  Object.assign(input, { isTTY: true, setRawMode: () => input });
  return { input, answer: askLine("Type 5: ", () => new Error("stopped"), input, output) };
}

it("Ctrl-C at the question is no answer: it throws, a closed input answers with nothing", async () => {
  const stopped = ask();
  stopped.input.write("5\u0003");
  await expect(stopped.answer).rejects.toThrow("stopped");
  const closed = ask();
  closed.input.end();
  await expect(closed.answer).resolves.toBe("");
  const typed = ask();
  typed.input.write(" 5 \r");
  await expect(typed.answer).resolves.toBe("5");
});
