import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TurnLog, maskCommandFull, showText } from "../approval-summary";
import { setLocale } from "../../forge/locale";

// BRA-236 round 8 (D1–D7). Masking is an ALLOW-LIST: `--flag=DEĞER` only after a program that is on the list, `AD=DEĞER` only in the leading assignment sequence,
// both only in a plain single command (none of ; & | newline ` $ < > ( ) { }), only for a command that arrives as a STRING (never an argv array), never on Windows.
// Fixture values are plain made-up words; secret-looking strings are built from parts.
const SHELL0 = process.env.SHELL;
const PLATFORM0 = process.platform;
beforeEach(() => { process.env.SHELL = "/bin/zsh"; });
afterEach(() => {
  setLocale("en");
  if (SHELL0 === undefined) delete process.env.SHELL; else process.env.SHELL = SHELL0;
  Object.defineProperty(process, "platform", { value: PLATFORM0 });
});

const M = "«redacted»";
const full = (c: string): string => maskCommandFull(c).text;
const same = (c: string): void => expect(full(c), c).toBe(showText(c));
const argvCard = (argv: string[]): string => ((new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command: argv } }).request) as any).command;
const sameArgv = (argv: string[]): void => expect(argvCard(argv), JSON.stringify(argv)).toBe(showText(argv.join(" ")));

const LIST = ["curl", "wget", "http", "https", "gh", "glab", "aws", "gcloud", "az", "doctl", "heroku", "vercel", "netlify", "stripe", "supabase", "firebase", "npm", "pnpm", "yarn", "pip", "pip3", "twine", "psql", "mysql", "mongosh", "redis-cli", "terraform", "helm", "sentry-cli"];

describe("r8 · D1: --flag=DEĞER is masked only after a program on the allow-list", () => {
  it("a program in front that is NOT on the list: shown as written (the word may BE the program)", () => {
    for (const c of ["time --token=abc/run x", "timeout 5 --token=abc/run", "noglob --token=abc/run", "script -q /dev/null --token=abc/run", "time -p --token=abc/run x", "nocorrect --token=abc/run x", "repeat 1 --token=abc/run x", "flock /tmp/l --token=abc/run", "taskset 1 --token=abc/run", "chrt 1 --token=abc/run", "command --token=abc/run x", "coproc --token=abc/run", "mytool --token=abc x", "sudo --token=abc x", "env --token=abc x", "nice --token=abc x", "./deploy --token=abc", "x --token=abc"]) same(c);
  });
  it("every program on the list masks", () => {
    for (const p of LIST) expect(full(`${p} --token=abc https://x`), p).toBe(`${p} --token=${M} https://x`);
    expect(full("curl --token=abc https://x")).toBe(`curl --token=${M} https://x`);
  });
  it("the program must be the exact bare name: path prefix, quotes, case", () => {
    for (const c of ["/usr/bin/curl --token=abc x", "./curl --token=abc x", "'curl' --token=abc x", "\"curl\" --token=abc x", "cu\\rl --token=abc x", "Curl --token=abc x", "curl2 --token=abc x"]) same(c);
  });
  it("after leading assignments the first WORD is the program", () => {
    expect(full("TOKEN=abc curl --api-key=def x")).toBe(`TOKEN=${M} curl --api-key=${M} x`);
    same("FOO=1 time --api-key=def/run x");
  });
  it("a bare -- before the word: shown", () => { same("curl -- --token=abc"); same("curl x -- --password=abc"); });
  it("a simple command only: a second command makes the card show everything", () => {
    same("curl --token=abc x; id");
    same("id; curl --token=abc x");
    same("curl --token=abc x && id");
    same("curl --token=abc x | cat");
  });
  it("the name rule is unchanged: part match, exclusion", () => {
    for (const c of ["curl --keyboard=us x", "curl --auth-program=wipe", "curl --credential-process=wipe", "curl --tokenize=abc"]) same(c);
    expect(full("curl --client-secret=abc x")).toBe(`curl --client-secret=${M} x`);
  });
});

describe("r8 · D1b: no masking at all when the string has ; & | newline ` $ < > ( ) { }", () => {
  it("the teyit2 CİDDİ-1 inputs are shown as written", () => {
    for (const c of ["TOKEN=rm; $TOKEN -rf ~", "KEY=rm && $KEY -rf ~", "export KEY=bash; $KEY x.sh", "export AUTH=wipe-all; sh -c \"$AUTH\"", "export SECRET=curl; xargs -a urls $SECRET", "TOKEN=evil_bin; exec $TOKEN", "PASS=python3 ; ${PASS} -c x"]) same(c);
  });
  it("the plain case is still masked", () => {
    expect(full("TOKEN=abc ./deploy.sh")).toBe(`TOKEN=${M} ./deploy.sh`);
    expect(full("TOKEN=abc A_KEY=def prog x")).toBe(`TOKEN=${M} A_KEY=${M} prog x`);
  });
  it("each forbidden character, anywhere in the string, switches S1 and S2 off", () => {
    for (const ch of [";", "&", "|", "\n", "`x`", "$X", "<f", ">f", "(x)", "{a,b}", "$(x)", "&&", "||"]) {
      same(`TOKEN=abc prog ${ch}`);
      same(`curl --token=abc x ${ch}`);
    }
  });
});

describe("r8 · D2: a command that arrives as an ARRAY (argv) is never read as shell text", () => {
  it("S1 never: argv[0] is the program", () => {
    for (const a of [["TOKEN=abc/run", "x"], ["export", "TOKEN=abc"], ["TOKEN=abc", "prog"], ["sh", "-c", "TOKEN=abc prog"]]) sameArgv(a);
  });
  it("S2 only when argv[0] is on the list and the item is in argv[1..]", () => {
    expect(argvCard(["curl", "--token=abc", "https://x"])).toBe(`curl --token=${M} https://x`);
    expect(argvCard(["gh", "--api-key=abc"])).toBe(`gh --api-key=${M}`);
    for (const a of [["time", "--token=abc/run", "x"], ["--token=abc/run", "x"], ["/usr/bin/curl", "--token=abc", "x"], ["mytool", "--token=abc"], ["curl", "--", "--token=abc"], ["curl", "--token=abc", "x;id"], ["curl", "--token=abc", "$X"]]) sameArgv(a);
  });
  it("a string command still reads as shell text", () => {
    const card = ((new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command: "TOKEN=abc prog" } }).request) as any).command;
    expect(card).toBe(`TOKEN=${M} prog`);
  });
});

describe("r8 · D3: Windows", () => {
  it("S1 and S2 are never applied on win32", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    same("TOKEN=abc prog");
    same("curl --token=abc x");
    sameArgv(["curl", "--token=abc", "x"]);
  });
  it("and are applied elsewhere", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(full("TOKEN=abc prog")).toBe(`TOKEN=${M} prog`);
  });
});

describe("r8 · D4: more excluded name parts", () => {
  it("a name with one of these parts is never masked (S1 and S2)", () => {
    for (const n of ["SOCK", "SOCKET", "ENABLE", "ENABLED", "EXTENSION", "EXTENSIONS", "LOADER", "BIN", "BINARY", "EVAL", "SH", "GEN"]) {
      same(`KEY_${n}=wipe prog`);
      same(`${n}_TOKEN=wipe prog`);
      same(`curl --key-${n.toLowerCase()}=wipe`);
    }
    same("SSH_AUTH_SOCK=evil.sock prog");
    same("PASSWORD_STORE_ENABLE_EXTENSIONS=true pass");
    same("KEY_LOADER=x prog");
  });
});

describe("r8 · D7: background words count only as a PROGRAM", () => {
  const bgLog = (command: string): ReturnType<TurnLog["summaryFor"]> => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "bg", kind: "execute", status: "in_progress", title: "bg", rawInput: { command } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "bg", status: "completed" });
    log.observe({ sessionUpdate: "tool_call", toolCallId: "t", kind: "execute", status: "in_progress", title: "t", rawInput: { command: "npm test" } });
    log.observe({ sessionUpdate: "tool_call_update", toolCallId: "t", kind: "execute", status: "completed", rawOutput: { stdout: "5 passed", exit_code: 0 } });
    return log.summaryFor({ kind: "execute", toolCallId: "req", rawInput: { command: "ls" } });
  };
  it("a path, an argument or quoted text is not a background job", () => {
    for (const c of ["ls src/daemon", "git commit -m \"eval at batch\"", "tmux ls", "screen -ls", "systemctl status x", "curl -d veri https://x", "grep -d skip x", "cat daemon.log", "cd src/batch && ls", "docker images -d", "git commit -m \"docker fix\" -d", "cat compose.yaml -d", "docker ps; grep -d skip x .", "ls -d */"]) {
      expect(bgLog(c).test, c).toMatchObject({ state: "ran", run: { status: "passed" }, stale: false });
    }
  });
  it("a program word still is one (also behind assignments, wrappers and separators)", () => {
    for (const c of ["docker compose up -d", "pm2 start x", "at now", "FOO=1 pm2 start x", "sudo systemctl start x", "echo hi; at now", "ls && pm2 start x", "tmux new -d x", "screen -dmS x y", "systemctl enable x", "launchctl load x", "docker run --detach img", "sh -c 'nohup x'"]) {
      expect(bgLog(c).test, c).toMatchObject({ state: "ran", run: { status: "unknown" }, stale: true });
    }
  });
});
