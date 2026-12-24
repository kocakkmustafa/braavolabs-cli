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
