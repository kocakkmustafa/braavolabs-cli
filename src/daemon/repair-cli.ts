import { createInterface } from "node:readline";
import { CONFIG_DIR, loadConfig } from "../forge/config";
import { parseModelFlag } from "../forge/daemon-client";
import { makeKeyStore } from "../forge/keys";
import { t } from "../forge/locale";
import { detectTheme } from "../forge/tui/theme";
import { suggestModel } from "../core/templates";
import { detectUserModels } from "./chat";
import * as gh from "./github";
import { REPAIR_USAGE, repairArgs, repairCommand } from "./repair-command";

/**
 * What was typed before a question was shown is no answer to it. Raw mode for a
 * moment also hands over a line without its Enter. A Ctrl-C among it still counts.
 */
export async function dropTyped(input: Pick<NodeJS.ReadStream, "setRawMode" | "on" | "off" | "resume" | "pause">, interrupt: () => void, ms = 50): Promise<void> {
  const see = (chunk: Buffer | string) => { if (String(chunk).includes("\x03")) interrupt(); };
  input.setRawMode(true);
  input.on("data", see);
  input.resume();
  try { await new Promise(resolve => setTimeout(resolve, ms)); }
  finally { input.pause(); input.off("data", see); input.setRawMode(false); }
}

/** Every Ctrl-C until the command ends, not only the first: a second one must not end it before a merge is undone. */
export function holdInterrupt(interrupt: () => void): () => void {
  process.on("SIGINT", interrupt);
  return () => { process.off("SIGINT", interrupt); };
}

/** The terminal side of `braavo repair`: keys, model, questions and Ctrl-C. */
export async function repairCli(argv: string[], positionals: string[], flags: Record<string, string | boolean>,
  usage: (message: string) => never, die: (message: string) => never): Promise<number> {
  const args = repairArgs(argv, positionals, flags);
  if (!args) return usage(REPAIR_USAGE);
  const keys = makeKeyStore();
  let target = args.model ? parseModelFlag(args.model) : undefined;
  if (args.model && !target) return usage(REPAIR_USAGE);
  if (!target) {
    const found = suggestModel("strong", await detectUserModels(keys.list().map(e => e.provider)));
    if (found.status !== "ok") return die(t("No usable model. Add a key (braavo keys add <provider>) or pull a local model."));
    target = { provider: found.provider, model: found.model };
  }
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  const release = holdInterrupt(interrupt);
  const ask = async (question: string, signal: AbortSignal) => {
    await dropTyped(process.stdin, interrupt);
    return askNow(question, signal);
  };
  const askNow = (question: string, signal: AbortSignal) => new Promise<string>(resolve => {
    if (signal.aborted) return resolve("");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const close = () => rl.close();
    signal.addEventListener("abort", close, { once: true });
    rl.once("SIGINT", interrupt);
    rl.once("close", () => { signal.removeEventListener("abort", close); resolve(""); });
    rl.question(question, answer => { resolve(answer); rl.close(); });
  });
  const theme = detectTheme(process.env, process.stdout);
  const color = (dark: number, light: number, line: string) => (theme.color ? `\x1b[38;5;${theme.light ? light : dark}m${line}\x1b[0m` : line);
  // For the renewal of the GitHub sign-in, which sets no limit of its own.
  const github = ((url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]) })) as unknown as gh.FetchLike;
  try {
    return await repairCommand(args, {
      configDir: CONFIG_DIR, config: loadConfig, keys, target, signal: stop.signal,
      githubToken: () => gh.currentToken(() => keys.get(gh.GITHUB_TOKEN_KEY), auth => keys.add(gh.GITHUB_TOKEN_KEY, JSON.stringify(auth)), gh.githubClientId(), github),
      print: line => console.log(line), write: text => { process.stdout.write(text); },
      paint: diff => diff.split("\n").map(l => (l.startsWith("+") ? color(153, 25, l) : l.startsWith("-") ? color(217, 131, l) : l)).join("\n"),
      ask: process.stdin.isTTY && process.stdout.isTTY ? ask : undefined,
    });
  } finally { release(); }
}
