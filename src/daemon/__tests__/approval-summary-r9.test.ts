import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TurnLog, maskCommandFull, renderApprovalSummary, showText } from "../approval-summary";

// BRA-236 round 9. The card (and the short summary) shows the command that WILL RUN, exactly. There is no masking in this PR:
// a program can never be hidden; a secret-looking value may stay in the open (masking is a separate ticket, BRA-337).
// K2 (the invariant, an oracle that shares no code with the production code): for EVERY input the card text is the raw command as the card writes it
// (control characters made visible), or its unchanged head with the "not shown in full" mark. The inputs are the reviewers' attack lists
// (fixtures/approval-card-inputs.json: the round 8 lists of both independent reviews, 585 inputs, 20 of them argv arrays).
const SHELL0 = process.env.SHELL;
beforeEach(() => { process.env.SHELL = "/bin/zsh"; });
afterEach(() => { if (SHELL0 === undefined) delete process.env.SHELL; else process.env.SHELL = SHELL0; });

type Input = string | string[];
const all = JSON.parse(readFileSync(join(__dirname, "fixtures", "approval-card-inputs.json"), "utf8")) as Input[];
const strings = all.filter((x): x is string => typeof x === "string");
const arrays = all.filter((x): x is string[] => Array.isArray(x));

const requestCard = (command: Input): string => ((new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command } }).request) as any).command;
/** What the card must say for an argv array: the items joined by a blank; an item with a blank, a quote or nothing in it is put in single quotes, so two different arrays never look alike. */
const argvShown = (argv: string[]): string => argv.map(i => (i === "" || /[\s'"]/.test(i) ? `'${i.replace(/'/g, "'\\''")}'` : i)).join(" ");
const GAP = / … \[\d+ characters not shown\] …\s*/;
/** The card command is the original, or the original's unchanged head and last part around the "not shown" mark. */
function faithful(card: string, original: string): string | null {
  if (!GAP.test(card)) return card === original ? null : "card differs from the command";
  const [head, ...rest] = card.split(GAP);
  const tail = rest[rest.length - 1];
  if (!original.startsWith(head)) return "head is not the command's head";
  if (!original.endsWith(tail)) return "tail is not the command's end";
  return null;
}

describe("r9 · K2: the card command is the raw command (every input, one test each)", () => {
  it("the fixture has the reviewers' lists", () => { expect(strings.length).toBeGreaterThanOrEqual(560); expect(arrays.length).toBe(20); });
  it.each(strings.map((c, i) => [i, c] as const))("string #%i is shown as written", (_i, c) => {
    expect(maskCommandFull(c).text).toBe(showText(c));
    if (!c.includes("«redacted»")) expect(maskCommandFull(c).text).not.toContain("«redacted»"); // some inputs spell the word themselves (round 8 ORTA-4): then it is shown as typed
    expect(faithful(requestCard(c), showText(c)), JSON.stringify(c)).toBeNull();
  });
  it.each(arrays.map((a, i) => [i, a] as const))("argv #%i is shown as its items, item borders visible", (_i, a) => {
    expect(faithful(requestCard(a), showText(argvShown(a))), JSON.stringify(a)).toBeNull();
    if (!a.some(i => i.includes("«redacted»"))) expect(requestCard(a)).not.toContain("«redacted»");
  });
});

describe("r9 · K2: the test line and the short summary never change the command", () => {
  const ran = (command: string | string[]): { command: string; brief: string } => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
    const s = log.summaryFor({ kind: "execute", toolCallId: "r", rawInput: { command: "ls" } });
    if (s.test.state !== "ran") throw new Error("no test run recorded");
    return { command: s.test.run.command ?? "", brief: s.test.run.brief ?? "" };
  };
  it("a test command with an address, `;` and `$`: command is the original, brief is its unchanged head", () => {
    for (const c of ["npm test https://x;$CI_TOKEN", "CI_TOKEN=evil npx vitest https://x;$CI_TOKEN", "npx vitest https://x/;rm -rf ~", "TOKEN=rm npm test https://a/;$TOKEN -rf ~", "npm test https://x/?token=abc"]) {
      const r = ran(c);
      expect(r.command, c).toBe(showText(c));
      expect(r.brief, c).not.toContain("‹URL");
      expect(r.brief, c).not.toContain("«redacted»");
      expect(showText(c).startsWith(r.brief.replace(GAP, "")) || faithful(r.brief, showText(c)) === null, c).toBe(true);
    }
  });
  it("a short test command: the brief is the command itself", () => { expect(ran("npm test").brief).toBe("npm test"); });
  it("a long test command: the brief is the unchanged head plus the existing mark", () => {
    const c = `npm test ${"a".repeat(30)};$X https://x/${"b".repeat(60)}`;
    const b = ran(c).brief;
    expect(GAP.test(b)).toBe(true);
    expect(showText(c).startsWith(b.split(GAP)[0])).toBe(true);
    expect(b).toMatch(/^npm test a+;\$X|^npm test a+/);
  });
  it("the whole card text carries no mask mark either", () => {
    const log = new TurnLog();
    const s = log.summaryFor({ kind: "execute", toolCallId: "r", rawInput: { command: "TOKEN=abc curl --token=abc https://x/?token=abc" } });
    expect(renderApprovalSummary(s)).toContain("TOKEN=abc curl --token=abc https://x/?token=abc");
  });
});

describe("r9 · K2: argv items keep their borders (two different arrays are never one text)", () => {
  it("[curl, --x=a b] and [curl, --x=a, b] differ", () => {
    expect(requestCard(["curl", "--x=a b"])).not.toBe(requestCard(["curl", "--x=a", "b"]));
    expect(requestCard(["curl", "--x=a b"])).toBe("curl '--x=a b'");
    expect(requestCard(["curl", "--x=a", "b"])).toBe("curl --x=a b");
  });
  it("an empty item and a quote are visible", () => {
    expect(requestCard(["echo", ""])).toBe("echo ''");
    expect(requestCard(["echo", "it's"])).toBe("echo 'it'\\\\''s'"); // the card doubles a backslash (existing rule of the visible form)
    expect(requestCard(["echo", "a", "", "b"])).not.toBe(requestCard(["echo", "a", "b"]));
  });
  it("plain items are shown as they are", () => { expect(requestCard(["curl", "--token=abc", "https://x"])).toBe("curl --token=abc https://x"); });
});

describe("r9 · K1: this PR's code produces no mask", () => {
  it("approval-shell.ts and approval-summary.ts hold no «redacted» and no mask machinery", () => {
    for (const f of ["../approval-shell.ts", "../approval-summary.ts"]) {
      const src = readFileSync(join(__dirname, f), "utf8");
      expect(src, f).not.toMatch(/redacted/i);
      for (const word of ["secretEdits", "S2_PROGRAMS", "SECRET_NAME_PARTS", "EXCLUDED_NAME_PARTS", "maskableValue", "shellMasksAssignments", "applyEdits", "CODE_PROGRAMS", "win32"]) expect(src, `${f} ${word}`).not.toContain(word);
    }
  });
});

describe("r9 · K3: a background word ANYWHERE in the command means \"unknown\" (r10 widened it)", () => {
  const bgLog = (command: string | string[]): ReturnType<TurnLog["summaryFor"]> => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "bg", kind: "execute", status: "in_progress", title: "bg", rawInput: { command } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "completed" });
    log.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command: "npm test" } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
    return log.summaryFor({ kind: "execute", toolCallId: "req", rawInput: { command: "ls" } });
  };
  const unknown = (c: string | string[]): void => { expect(bgLog(c).test, JSON.stringify(c)).toMatchObject({ state: "ran", run: { status: "unknown" }, stale: true }); };
  const clean = (c: string | string[]): void => { expect(bgLog(c).test, JSON.stringify(c)).toMatchObject({ state: "ran", run: { status: "passed" }, stale: false }); };

  it("the eight escapes of round 8", () => {
    for (const c of ["npx pm2 start x", "timeout 5 nohup x", "xargs nohup x", "$(nohup x)", "launchctl submit -l x ./w.sh", "docker run -dit img", "sudo -b x", "ssh -f h x"]) unknown(c);
  });
  it("the whole list, in any position", () => {
    for (const c of ["nohup x", "setsid x", "disown", "at now", "batch", "daemon x", "daemonize x", "start-stop-daemon --start x", "systemd-run x", "pm2 start x", "forever start x", "crontab -", "stdbuf -o0 nohup x", "echo `nohup x`", "find . -exec nohup x {} \\;", "watch nohup x", "fish -c 'nohup x'", "FOO=1 pm2 start x", "ls && pm2 start x"]) unknown(c);
  });
  it("systemctl / launchctl with a start word", () => {
    for (const c of ["systemctl start x", "systemctl restart x", "systemctl enable x", "systemctl --user start x", "launchctl load x", "launchctl bootstrap gui/1 x", "launchctl kickstart -k x", "launchctl submit -l x y", "sudo systemctl start x"]) unknown(c);
  });
  it("tmux / screen with a short flag set holding d", () => {
    for (const c of ["tmux new -d x", "tmux new-session -d x", "screen -dmS x y", "screen -d -m x", "tmux new -ds x"]) unknown(c);
  });
  it("docker / podman / compose with -d (also in a set) or --detach", () => {
    for (const c of ["docker compose up -d", "docker run -d img", "docker run -dit img", "docker run -itd img", "docker run --detach img", "docker run --detach=true img", "podman run -dit img", "compose up -d", "docker-compose up -d", "timeout 9 docker run -d img"]) unknown(c);
  });
  it("sudo -b, ssh -f, a lone &", () => {
    for (const c of ["sudo -b x", "ssh -f h x", "ssh -fN h", "sleep 9 &", "a & b", "a&b", "sh -c 'sleep 9 &'"]) unknown(c);
  });
  it("an argv array is read the same way", () => { unknown(["docker", "run", "-dit", "img"]); unknown(["npx", "pm2", "start", "x"]); });
  it("a path part, an ordinary flag, `&&`, `eval`: not a background job", () => {
    for (const c of ["cat daemon.log", "tmux ls", "screen -ls", "systemctl status x", "curl -d veri https://x", "grep -d skip x", "a && b", "ls && ls", "cat compose.yaml -d", "ls -d */", "sudo ls", "ssh h ls", "echo a 2>&1", "ls &> out"]) clean(c);
  });
  it("known false alarms (r10 L1/L2 made the rule safer): a quoted word, a path part, a flag of another command", () => { for (const c of ["git commit -m \"at batch\"", "ls src/daemon", "./at", "cd src/batch && ls", "docker ps; grep -d skip x .", "eval ls"]) unknown(c); });
});
