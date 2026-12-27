import { createInterface as lines } from "node:readline";

/** One line from the terminal, trimmed. A closed input answers "", Ctrl-C throws `stopped`: that is no answer. */
export function askLine(question: string, stopped: () => Error, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stderr): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = lines({ input, output });
    rl.once("SIGINT", () => { reject(stopped()); rl.close(); });
    rl.once("close", () => resolve(""));
    rl.question(question, answer => { resolve(answer.trim()); rl.close(); });
  });
}

/** One hidden line from the terminal, asked on the alternate screen so that no code or password stays in the scrollback. */
export async function readOwner(signal: AbortSignal, screen: string): Promise<string> {
  const { Writable } = await import("node:stream");
  const { createInterface } = await import("node:readline/promises");
  signal.throwIfAborted();
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true });
  const cancel = new AbortController();
  rl.once("close", () => cancel.abort());
  rl.once("SIGINT", () => {
    cancel.abort();
    process.emit("SIGINT", "SIGINT");
  });
  try {
    process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H" + screen + "\n> ");
    return await rl.question("", { signal: AbortSignal.any([signal, cancel.signal]) });
  } finally {
    rl.close();
    process.stdout.write("\x1b[2J\x1b[H\x1b[?1049l");
  }
}
