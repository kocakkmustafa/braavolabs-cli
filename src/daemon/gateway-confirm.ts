import { execFile } from "node:child_process";

/**
 * EK1-06: giving a tool access is an act of the person at the computer. The daemon itself asks the system to confirm it
 * (Touch ID or the password of the computer), so holding the daemon's own token, or running `braavo` in a terminal of its
 * own, is not enough for a program. Only the system's answer counts; anything else is a no.
 */
export type Confirmation = "yes" | "no" | "unavailable";
export type Confirm = (reason: string, signal?: AbortSignal) => Promise<Confirmation>;

const WAIT_MS = 120_000;
/** LAPolicyDeviceOwnerAuthentication (2): biometry, or the password. The reason comes as an argument, never as script text. */
export const CONFIRM_SCRIPT = `
ObjC.import("LocalAuthentication"); ObjC.import("Foundation");
function run(argv) {
  const context = $.LAContext.alloc.init;
  if (argv[1] === "silent") context.interactionNotAllowed = true;
  if (!context.canEvaluatePolicyError(2, Ref())) return "unavailable";
  let done = false, yes = false;
  context.evaluatePolicyLocalizedReasonReply(2, $(argv[0]), (ok) => { yes = ok === true || ok === 1; done = true; });
  const end = Date.now() + ${WAIT_MS};
  while (!done && Date.now() < end) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
  if (!done) context.invalidate;
  return done && yes ? "yes" : "no";
}`;

export type ExecFile = (file: string, args: string[], options: { timeout: number; signal?: AbortSignal }, done: (error: Error | null, stdout: string) => void) => void;

/** `silent`: the system may show nothing, so the answer is never "yes" (used to prove the way to the system in a test). */
export function systemConfirm(o: { platform?: NodeJS.Platform; exec?: ExecFile; silent?: boolean } = {}): Confirm {
  const exec = o.exec ?? (execFile as unknown as ExecFile);
  return (reason, signal) => new Promise(resolve => {
    if ((o.platform ?? process.platform) !== "darwin") { resolve("unavailable"); return; }
    exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", CONFIRM_SCRIPT, reason, ...(o.silent ? ["silent"] : [])],
      { timeout: WAIT_MS + 5_000, ...(signal ? { signal } : {}) }, (error, stdout) => {
        const said = error ? "" : stdout.trim();
        resolve(said === "yes" ? "yes" : said === "unavailable" ? "unavailable" : "no");
      });
  });
}
