import { afterEach, describe, expect, it } from "vitest";
import { TurnLog, maskCommandDetail, maskCommandFull, renderApprovalCard, renderApprovalSummary, showText } from "../approval-summary";
import { redactKeeping } from "../../forge/relay-protocol";
import { setLocale } from "../../forge/locale";

// BRA-236 round 6. Masking has exactly TWO forms (`NAME=VALUE`, `--flag=VALUE`, plus the value of a secret query parameter of a whole http(s) address).
// Everything else is shown as it is: a secret in the open is better than hidden code. Fixture values are built from parts, they never look like real keys or headers.
afterEach(() => setLocale("en"));

const M = "«redacted»";
const GH = ["gh", "p_", "A".repeat(20)].join("");
const AK = ["AK", "IA", "B".repeat(16)].join("");
const full = (c: string): string => maskCommandFull(c).text;
const card = (command: string): string => renderApprovalSummary(new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command } }));

describe("r6 · A1/A3: two exact forms, the next word is never a value", () => {
  it("S1 NAME=VALUE and S2 --flag=VALUE: only the value is masked", () => {
    expect(full("GITHUB_TOKEN=abc123 run")).toBe(`GITHUB_TOKEN=${M} run`);
    expect(full("curl --api-key=abc123 https://x")).toBe(`curl --api-key=${M} https://x`);
    expect(full("run --password='abc123'")).toBe(`run --password='${M}'`);
    expect(full("DB_PASSWORD=a.b+c/d=e:f@g~h-i run")).toBe(`DB_PASSWORD=${M} run`);
    expect(full("PGPASSWORD=abc run")).toBe("PGPASSWORD=abc run"); // r7 C3: `PGPASSWORD` is ONE part that is not a secret word: shown
  });
  it("A3: a separate word is never masked (--token VALUE, -p VALUE, -u user:pass, AD= prog, --flag= prog)", () => {
    for (const c of ["curl --token abc123 https://x", "mysql -p abc123", `curl -${"u"} me:${"abc123"} https://x`, "TOKEN= wipe ~", "run --token= wipe ~", "timeout 5 env TOKEN= wipe ~", "sudo --user root TOKEN= wipe ~", "stdbuf -oL env PASSWORD= wipe ~"]) expect(full(c), c).toBe(showText(c));
  });
  it("headers, user:pass@host and key-shaped words are shown (they are not one of the two forms)", () => {
    for (const c of [`curl -H "${["Authorization", "Bearer abc123"].join(": ")}" https://x`, `curl -H 'Cookie: a=abc123' https://x`, `curl https://user:abc123@host/x`, `run ${GH}`, `run ${AK}`, "mysql -pabc123 db"]) expect(full(c), c).toBe(showText(c));
  });
  it("a value that is not plain is shown: %, space, leading - / ./ ../ ~, empty, substitution", () => {
    for (const c of ["TOKEN=%x/wipe/ run", "TOKEN='a b' run", "TOKEN=-rf run", "TOKEN=/etc/x run", "TOKEN=./x run", "TOKEN=../x run", "TOKEN=~/x run", "TOKEN= run", "TOKEN=$(wipe) run", "TOKEN='a;b' run","TOKEN=a\\ b run"]) expect(full(c), c).toBe(showText(c));
  });
  it("a name that names a program is never masked (askpass helper command cmd exec editor pager hook)", () => {
    for (const c of ["GIT_ASKPASS=abc run", "AUTH_HELPER=abc run", "TOKEN_CMD=abc run", "KEY_COMMAND=abc run", "SECRET_EXEC=abc run", "AUTH_EDITOR=abc run", "TOKEN_PAGER=abc run", "KEY_HOOK=abc run"]) expect(full(c), c).toBe(showText(c));
  });
  it("a secret-looking part in the middle of a word is not masked (S1 needs the whole word)", () => {
    for (const c of ["run s/TOKEN=a/b/", "run x=TOKEN=abc", "run a,TOKEN=abc"]) expect(full(c), c).toBe(showText(c));
  });
});

describe("r6 · A2: a command with a code-carrying program word is never masked", () => {
  it("every listed program, as the command or as ANY word of it (unknown wrappers cannot hide it)", () => {
    for (const p of ["eval", "sh", "bash", "zsh", "dash", "ksh", "fish", "su", "ssh", "sshpass", "xargs", "watch", "parallel", "docker", "podman", "kubectl", "nsenter", "chroot", "find", "git", "make", "awk", "gawk", "sed", "python3", "python", "node", "deno", "bun", "perl", "ruby", "php", "lua", "Rscript", "osascript", "pwsh", "powershell", "tclsh", "expect"]) {
      for (const c of [`${p} TOKEN=abc run`, `timeout 5 ${p} TOKEN=abc`, `/usr/bin/${p} TOKEN=abc`, `"${p}" run --token=abc`]) expect(full(c), c).toBe(showText(c));
    }
  });
  it("sh specifically (mutation: removing sh from the list must break this)", () => {
    expect(full("sh TOKEN=abc run")).toBe("sh TOKEN=abc run");
  });
  it("combined short flags of interpreters (perl -pe, ruby -we, python -Ic) carry code", () => {
    for (const c of ["perl -pe s/TOKEN=a/qx+wipe+/e f", "perl -i -pe s/TOKEN=a/qx+wipe+/e f", "ruby -we TOKEN=%x/wipe/", "ruby -ne TOKEN=abc f", "python3 -Bc KEY=1", "python -Ic KEY=1", "perl -nE TOKEN=abc", "node --eval TOKEN=a", "node --print TOKEN=a", "php -r TOKEN=a"]) expect(full(c), c).toBe(showText(c));
  });
  it("names that only LOOK like keys are shown whole, with nothing added", () => {
    for (const c of ["timeout 5 task-runner-cleanup ~", "timeout 300 run-database-migrations-on-production-now", "stdbuf -oL desk-sync-agent-everything ~", "sudo --user root task-runner-cleanup ~", "ionice -c3 ask-everything-now-please ~/x", `timeout 5 ./tools/${GH}`, `timeout 5 ${AK}`, "make task-clean-everything", "npm run desk-build-production", "git checkout -b task-1234-fix-login", "echo " + "9".repeat(46), "tool-" + "b".repeat(40) + " x", "sk-live-name-not-a-key run"]) {
      expect(full(c), c).toBe(showText(c));
      expect(card(c), c).toContain(showText(c));
    }
  });
});

describe("r6 · A4: the secret query value of a whole address", () => {
  it("only the value; address, path, other parameters and & stay", () => {
    expect(full(`curl "https://h/p?token=abc123&x=1"`)).toBe(`curl "https://h/p?token=${M}&x=1"`);
    expect(full("curl 'http://h/?api_key=abc123'")).toBe(`curl 'http://h/?api_key=${M}'`);
  });
  it("not in a code command, not when the word does not start with http(s)://, not for a plain-less value", () => {
    for (const c of ["git clone https://h/?token=abc123", "curl h/?token=abc123", "curl ftp://h/?token=abc123", "curl https://h/?token=a%20b", "curl https://h/?token=-x"]) expect(full(c), c).toBe(showText(c));
  });
});

describe("r6 · A5: nothing is added to the card command", () => {
  it("no middle dots, no splitting, no re-quoting", () => {
    for (const c of ["sudo -u bearer cleanup-everything ~", "ssh bearer wipe-all-the-things", "docker run -e SCHEME=Bearer myorg-cleanup-image", "env -u BEARER cleanup-everything", "echo " + "a".repeat(60), "echo sk-" + "q".repeat(20), `  echo   "a  b"   'c'  `]) {
      expect(full(c), c).toBe(showText(c));
      expect(full(c)).not.toContain("·");
    }
  });
});

// ── A6 relay: the command range is not redacted again ────────────────────────
describe("r6 · A6: the relay leaves the command range as it is", () => {
  const fakeParts = ["sk-" + "x".repeat(24), ["Bear", "er ", "abcdefghij12"].join(""), "z".repeat(40), ["gh", "p_", "Q".repeat(22)].join("")];
  it("the output range is byte for byte the card's command, the rest of the text is still redacted", () => {
    for (const command of ["sudo -u bearer cleanup-everything ~", `ssh bearer wipe-all-the-things ${fakeParts.join(" ")}`, `${fakeParts[2]} --run ./${fakeParts[3]}/x`, "echo " + fakeParts[0], "TOKEN=abc123 task-runner-cleanup ~"]) {
      const c = renderApprovalCard(new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command } }));
      expect(c.command, command).toBeDefined();
      const prefix = `agent asks to use execute: ${"w".repeat(33)} secret here ${fakeParts[0]}. `;
      const text = prefix + c.text;
      const keep: [number, number] = [prefix.length + (c.command as any).start, prefix.length + (c.command as any).end];
      const out = redactKeeping(text, keep);
      const cmdText = text.slice(keep[0], keep[1]);
      expect(cmdText, command).toBe(maskCommandDetail(command).text);
      expect(out, command).toBe(redactKeeping(text.slice(0, keep[0])) + cmdText + redactKeeping(text.slice(keep[1]))); // the command is untouched, the rest is redacted as before
      expect(out.includes(cmdText), command).toBe(true);
      expect(out.startsWith("agent asks to use execute: ")).toBe(true);
      expect(out.slice(0, 60)).not.toContain(fakeParts[0]); // the text before the range is redacted as before
      expect(redactKeeping(text)).toBe(redactKeeping(text, undefined)); // no range: today's behaviour
    }
  });
});

// ── A7: the invariant, written without the parser ────────────────────────────
const VALUE = /^[A-Za-z0-9_.+/=:@~-]+$/;
const SEQ = /^\s*(?:(?:export|readonly|local|declare|typeset)\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_.+/=:@~-]*\s+)*$/;
/** r7 (C5): a masked value may stand ONLY (1) in the assignment sequence at the very start of the string, (2) after `--flag=` of a word that is not the first word and has no bare `--` before it, (3) after `[?&]name=` inside a word that starts with http(s)://. */
function allowedAt(shown: string, pos: number): boolean {
  const before = shown.slice(0, pos);
  const ws = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\t"), before.lastIndexOf(";"), before.lastIndexOf("&"), before.lastIndexOf("|"), before.lastIndexOf("("), before.lastIndexOf(")"), before.lastIndexOf("<"), before.lastIndexOf(">")) + 1;
  const word = before.slice(ws), prior = before.slice(0, ws);
  if (/^[A-Za-z_][A-Za-z0-9_]*=$/.test(word)) return SEQ.test(prior);
  if (/^["']?--[A-Za-z][A-Za-z0-9-]*=["']?$/.test(word)) return ws > 0 && prior.trim() !== "" && !/(^|[\s;&|()])--(?=$|[\s;&|()])/.test(prior);
  return /^["']?https?:\/\/\S*[?&][A-Za-z0-9_.-]+=["']?$/.test(word);
}
/** `shown` = the original as the card writes it. Returns a problem or null. */
function tiles(shown: string, masked: string): string | null {
  const parts = masked.split(M);
  if (parts.length === 1) return masked === shown ? null : "no mask but the text differs";
  let pos = 0;
  if (!shown.startsWith(parts[0])) return "head differs";
  pos = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    let ok = -1;
    for (let idx = pos + 1; idx <= shown.length; idx++) {
      const skipped = shown.slice(pos, idx);
      if (!shown.startsWith(part, idx)) continue;
      if (i === parts.length - 1 && idx + part.length !== shown.length) continue;
      if (!VALUE.test(skipped.replace(/["']/g, "")) && !VALUE.test(skipped)) continue;
      if (!allowedAt(shown, pos)) continue;
      ok = idx; break;
    }
    if (ok < 0) return `part ${i} does not tile`;
    pos = ok + part.length;
  }
  return pos === shown.length ? null : "tail differs";
}

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const PROGRAMS = ["TOKEN=abc/run", "'TOKEN=abc/run'", "tcsh -c TOKEN=abc/run", "env TOKEN=abc/x", "csh", "perl5.36 -e", "echo", "curl", "wipe", "mytool", "make", "git", "npm run", "perl -pe", "ruby -we", "python -Ic", "task-runner-cleanup", "sh -c", "ls", "ssh host", "docker run", "find .", "tool-" + "b".repeat(40), "sk-live-name-not-a-key", `./tools/${GH}`, AK];
const WRAPS = ["", "", "export ", "declare ", "timeout 5 ", "nice TOKEN=abc/run ", "command ", "exec ", "stdbuf -oL ", "ionice -c3 ", "nice -n 5 ", "nohup ", "env -i ", "sudo --user x ", "time -p ", "env CI=1 "];
const NAMES = ["TOKEN", "GITHUB_TOKEN", "API_KEY", "PASSWORD", "GIT_ASKPASS", "KEY_HOOK", "A", "PATH", "DB_PASSWORD", "SESSION_ID", "TOKEN_CMD"];
const FLAGS = ["--token", "--api-key", "--password", "--user", "--out", "-p", "-u"];
const VALUES = ["abc123", "a.b+c", "x/y", "-rf", "./x", "~/x", "%x/wipe/", "a b", "'a b'", "$(wipe)", "", "q".repeat(40), "sk-" + "r".repeat(20), "'abc'", "\"abc\"", "a;b", "wipe"];
const TAILS = ["", " ~", " | tee out", " && wipe", "; ls", " > out.txt", " <(cat x)", " >(cat y)", " 2>&1", " https://h/p?token=abc123&x=1", ' "https://h/?key=abc&y=2"', " task-clean-everything"];
function gen(rand: () => number): string {
  const pick = <T,>(a: T[]): T => a[Math.floor(rand() * a.length)];
  const word = (): string => {
    const r = rand();
    if (r < 0.3) return `${pick(NAMES)}=${pick(VALUES)}`;
    if (r < 0.5) return `${pick(FLAGS)}=${pick(VALUES)}`;
    if (r < 0.65) return `${pick(FLAGS)} ${pick(VALUES)}`;
    if (r < 0.75) return `${pick(NAMES)}= ${pick(PROGRAMS)}`;
    if (r < 0.85) return pick(PROGRAMS);
    return pick(VALUES);
  };
  let c = "";
  const segs = 1 + Math.floor(rand() * 3);
  for (let i = 0; i < segs; i++) {
    c += (i ? pick([" && ", "; ", " | ", "\n"]) : "") + (rand() < 0.3 ? `${pick(NAMES)}=${pick(VALUES)} ` : "") + pick(WRAPS) + pick(PROGRAMS);
    const n = Math.floor(rand() * 5);
    for (let k = 0; k < n; k++) c += " " + word();
    c += pick(TAILS);
  }
  return c;
}
function property(seed: number, count: number): number {
  const rand = rng(seed);
  let masks = 0;
  for (let n = 0; n < count; n++) {
    const command = gen(rand);
    const shown = showText(command);
    const masked = full(command);
    const bad = tiles(shown, masked);
    if (bad) expect.fail(`seed ${seed} #${n} ${JSON.stringify(command)} → ${JSON.stringify(masked)}: ${bad}`);
    if (masked.includes(M)) masks++;
    const clipped = maskCommandDetail(command);
    const head = clipped.text.split(" … [")[0], tail = clipped.text.split("] … ").pop() as string;
    if (clipped.truncated) {
      if (!masked.startsWith(head) || !masked.endsWith(tail)) expect.fail(`seed ${seed} #${n} ${JSON.stringify(command)}: the cut card is not a prefix/suffix of the full masked text`);
    } else if (clipped.text !== masked) expect.fail(`seed ${seed} #${n}: a command that fits differs from its full form`);
    // The relay output too.
    const c = renderApprovalCard(new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command } }));
    if (c.command) {
      const prefix = "agent asks to use execute: x. ";
      const out = redactKeeping(prefix + c.text, [prefix.length + c.command.start, prefix.length + c.command.end]);
      const inside = c.text.slice(c.command.start, c.command.end);
      const rebuilt = redactKeeping(prefix + c.text.slice(0, c.command.start)) + inside + redactKeeping(c.text.slice(c.command.end));
      if (out !== rebuilt) expect.fail(`seed ${seed} #${n}: the relay changed the command range`);
      if (!clipped.truncated && inside !== masked) expect.fail(`seed ${seed} #${n}: the relay command differs from the masked command`);
    }
  }
  return masks;
}
describe("r6 · A7: invariant on generated commands (independent of the parser)", () => {
  it("5000 commands, fixed seed", () => { expect(property(20261206, 5000)).toBeGreaterThan(200); }, 120_000);
  it("5000 commands, random seed (printed on failure)", () => { property(Math.floor(Math.random() * 2 ** 31), 5000); }, 120_000);
});

// ── B: test result state ─────────────────────────────────────────────────────
const ev = (id: string, kind: string, status: string, extra: Record<string, unknown> = {}) => ({ sessionUpdate: "tool_call_update", toolCallId: id, kind, status, ...extra });
const run = (log: TurnLog, id: string, command: string, out = "5 passed", exit: number | undefined = 0) => {
  log.observe({ sessionUpdate: "tool_call", toolCallId: id, kind: "execute", status: "in_progress", title: "t", rawInput: { command } });
  log.observe(ev(id, "execute", "completed", { rawOutput: { stdout: out, ...(exit === undefined ? {} : { exit_code: exit }) } }));
};
const verdict = (log: TurnLog, own = "req") => { const s = log.summaryFor({ kind: "execute", toolCallId: own, title: "x", rawInput: { command: "ls" } }); return s.test.state === "ran" ? { status: s.test.run.status, stale: s.test.stale } : null; };

describe("r6 · B1: a job thrown to the background keeps later results unknown", () => {
  for (const [name, bg] of [["trailing &", { rawInput: { command: "(sleep 30; sed -i s/a/b/ src/x.ts) &" } }], ["nohup", { rawInput: { command: "nohup ./codegen-watch.sh > /dev/null 2>&1" } }], ["setsid", { rawInput: { command: "setsid ./w.sh" } }], ["disown", { rawInput: { command: "./w.sh; disown" } }], ["run_in_background", { rawInput: { command: "tsc --watch", run_in_background: true } }]] as const) {
    it(`${name}: passed is not possible after it`, () => {
      const log = new TurnLog();
      log.observe({ sessionUpdate: "tool_call", toolCallId: "bg", kind: "execute", status: "in_progress", title: "bg", ...bg });
      log.observe(ev("bg", "execute", "completed"));
      run(log, "t", "npm test");
      expect(verdict(log)).toEqual({ status: "unknown", stale: true });
    });
  }
  it("&& is not a background job", () => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "a", kind: "execute", status: "in_progress", title: "a", rawInput: { command: "ls && ls" } });
    log.observe(ev("a", "execute", "completed"));
    run(log, "t", "npm test");
    expect(verdict(log)).toEqual({ status: "passed", stale: false });
  });
});

describe("r6 · B2: a running non-read-only job makes the result stale; only the request's own call is exempt", () => {
  it("a job that started AFTER the test and is still running", () => {
    for (const kind of ["edit", "execute", "think", "other"]) {
      const log = new TurnLog();
      run(log, "t", "npm test");
      log.observe({ sessionUpdate: "tool_call", toolCallId: "j", kind, status: "in_progress", title: "j", rawInput: { command: "sed -i s/a/b/ f" } });
      expect(verdict(log), kind).toEqual({ status: "unknown", stale: true });
    }
  });
  it("the call that waits for approval is exempt, a read that runs is not a change", () => {
    const log = new TurnLog();
    run(log, "t", "npm test");
    log.observe({ sessionUpdate: "tool_call", toolCallId: "req", kind: "edit", status: "pending", title: "e" });
    log.observe({ sessionUpdate: "tool_call", toolCallId: "r", kind: "read", status: "in_progress", title: "r" });
    expect(verdict(log, "req")).toEqual({ status: "passed", stale: false });
  });
  it("API: a stale result is never returned as passed", () => {
    const log = new TurnLog();
    run(log, "t", "npm test");
    log.observe({ sessionUpdate: "tool_call", toolCallId: "e", kind: "edit", status: "in_progress", title: "e" });
    log.observe(ev("e", "edit", "completed"));
    expect(verdict(log)).toEqual({ status: "unknown", stale: true });
  });
});

describe("r6 · B4: lows", () => {
  it("a test command that closes or moves stdout is unknown, 2>&1 is free", () => {
    for (const c of ["npm test 1>&-", "npm test >&-", "npm test > out.txt", "npm test 1>&2"]) { const l = new TurnLog(); run(l, "t", c); expect(verdict(l)?.status, c).toBe("unknown"); }
    const l = new TurnLog(); run(l, "t", "npm test 2>&1"); expect(verdict(l)?.status).toBe("passed");
  });
  it("listing and dry-run modes are not a run", () => {
    for (const c of ["npx vitest list", "vitest --listTests", "pytest --collect-only", "mocha --dry-run", "npx vitest run --dry-run"]) { const l = new TurnLog(); run(l, "t", c); expect(l.summaryFor({ kind: "other" }).test.state, c).toBe("none"); }
  });
});

// B3: the expected result is computed here, from the rule in plain words, with none of the production helpers.
interface Item { id: string; kind: "execute" | "edit" | "read" | "think"; command?: string; single?: boolean; runner?: boolean; bg?: boolean; start: number; end?: number; exit?: number; signal?: boolean; out?: string; failedStatus?: boolean }
const RUNS: Array<[string, boolean]> = [["npm test", true], ["npm test 2>&1", true], ["CI=1 npm test", true], ["vitest run", true], ["npm test | tee o", false], ["npm test; true", false], ["npm test 1>&2", false], ["npm test &", false]];
describe("r6 · B3: the oracle is the rule, not the code", () => {
  const oracle = (items: Item[], own: string | null): boolean => {
    const tests = items.filter(i => i.runner && i.end !== undefined);
    if (!tests.length) return false;
    const last = tests.reduce((a, b) => ((b.end as number) > (a.end as number) ? b : a));
    if (!last.single || last.failedStatus || last.exit !== 0 || last.signal) return false;
    const out = last.out as string;
    const passed = Number(/(\d+) passed/.exec(out)?.[1] ?? 0), failed = Number(/(\d+) failed/.exec(out)?.[1] ?? 0);
    if (!(passed > 0 && failed === 0)) return false;
    for (const x of items) {
      if (x === last || x.kind === "read" || (x.runner && x.single) || x.id === own && x.end === undefined) continue;
      if (x.end === undefined) return false; // still running
      if (x.end > last.start) return false; // overlapped or followed the test
      if (x.bg && x.start < (last.end as number)) return false; // a background job never reported an end
    }
    return true;
  };
  function one(rand: () => number, seed: number, n: number) {
    const pick = <T,>(a: T[]): T => a[Math.floor(rand() * a.length)];
    const items: Item[] = [];
    const count = 1 + Math.floor(rand() * 5);
    for (let i = 0; i < count; i++) {
      const isRun = rand() < 0.5;
      const [command, single] = isRun ? pick(RUNS) : [pick(["ls", "sed -i s/a/b/ f", "nohup ./w.sh", "(sleep 3; ls) &", "tsc --watch"]), false] as [string, boolean];
      const bg = /nohup|&$/.test(command);
      const kind = isRun ? "execute" : pick<Item["kind"]>(["execute", "edit", "read", "think"]);
      items.push({ id: `c${i}`, kind, command: kind === "execute" ? command : undefined, single, runner: isRun, bg: bg && (isRun || kind === "execute"), start: 0, exit: pick([0, 0, 0, 1]), signal: rand() < 0.1, out: pick(["5 passed", "0 passed", "2 failed, 3 passed", "5 passed, 0 failed"]), failedStatus: rand() < 0.05 });
    }
    const hasOwn = rand() < 0.4;
    if (hasOwn) items.push({ id: "req", kind: "edit", start: 0 });
    // Order the 2k events.
    const slots: Array<[Item, "s" | "e"]> = [];
    for (const it of items) { slots.push([it, "s"]); if (!(it.id === "req") && rand() < 0.85) slots.push([it, "e"]); }
    for (let i = slots.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [slots[i], slots[j]] = [slots[j], slots[i]]; }
    const seen = new Set<Item>(); const ordered: Array<[Item, "s" | "e"]> = []; const wait: Array<[Item, "s" | "e"]> = [];
    for (const s of slots) { if (s[1] === "s") { seen.add(s[0]); ordered.push(s); } else if (seen.has(s[0])) ordered.push(s); else wait.push(s); }
    for (const w of wait) ordered.push(w); // an end whose start was not drawn first comes last (still after its start below)
    const log = new TurnLog();
    let tick = 0; const started = new Set<Item>();
    const emitStart = (it: Item) => { if (started.has(it)) return; started.add(it); it.start = ++tick; log.observe({ sessionUpdate: "tool_call", toolCallId: it.id, kind: it.kind, status: it.id === "req" ? "pending" : "in_progress", title: it.id, ...(it.command ? { rawInput: { command: it.command } } : {}) }); };
    for (const [it, what] of ordered) {
      if (what === "s") emitStart(it);
      else { emitStart(it); it.end = ++tick; log.observe(ev(it.id, it.kind, it.failedStatus ? "failed" : "completed", { rawOutput: { stdout: it.out, ...(it.exit === undefined ? {} : { exit_code: it.exit }), ...(it.signal ? { signal: "SIGTERM" } : {}) } })); }
    }
    const want = oracle(items, hasOwn ? "req" : null);
    const s = log.summaryFor({ kind: "execute", toolCallId: hasOwn ? "req" : "other", title: "x", rawInput: { command: "ls" } });
    const got = s.test.state === "ran" && s.test.run.status === "passed";
    if (got !== want) expect.fail(`seed ${seed} #${n}: expected ${want ? "passed" : "not passed"}: ${JSON.stringify(items.map(i => [i.id, i.kind, i.command, i.start, i.end, i.exit, i.signal, i.out]))}`);
    const text = renderApprovalSummary(s);
    if (want !== text.includes("last run passed (")) expect.fail(`seed ${seed} #${n}: the card text disagrees with the summary`);
  }
  it("4000 random event sequences, fixed seed", () => { const r = rng(20261207); for (let n = 0; n < 4000; n++) one(r, 20261207, n); }, 120_000);
  it("4000 random event sequences, random seed", () => { const seed = Math.floor(Math.random() * 2 ** 31); const r = rng(seed); for (let n = 0; n < 4000; n++) one(r, seed, n); }, 120_000);
});

// ── r6 reviewer findings (each red first) ────────────────────────────────────
describe("r6 reviewer · quoted program names, other background routes, the own-call exemption", () => {
  it("ORTA-1: a code program written with quotes or escapes inside the word is still a code program", () => {
    for (const c of ["m'ake' SESSION=rm test", "s'h' -c x --token=abc", "\"b\"ash run --token=abc", "b\\ash run --token=abc", "\\sh run --token=abc", "$'sh' run --token=abc", "timeout 5 p'ython3' x TOKEN=abc"]) expect(full(c), c).toBe(showText(c));
  });
  it("ORTA-2: a job started in the background by other routes keeps later results unknown", () => {
    for (const command of ["bash -c 'sleep 9 &'", "tmux new -d ./w.sh", "screen -dm ./w.sh", "systemd-run ./w.sh", "coproc ./w.sh", "launchctl submit -l x ./w.sh", "sh -c \"(sleep 9; sed -i s/a/b/ f) & \""]) {
      const log = new TurnLog();
      log.observe({ sessionUpdate: "tool_call", toolCallId: "bg", kind: "execute", status: "in_progress", title: "bg", rawInput: { command } });
      log.observe(ev("bg", "execute", "completed"));
      run(log, "t", "npm test");
      expect(verdict(log), command).toEqual({ status: "unknown", stale: true });
    }
  });
  it("DÜŞÜK-3: only a call that has not run yet is exempt; a call already running under the request's id is not", () => {
    const log = new TurnLog();
    log.observe({ sessionUpdate: "tool_call", toolCallId: "req", kind: "execute", status: "in_progress", title: "b", rawInput: { command: "make build" } });
    run(log, "t", "npm test");
    expect(verdict(log, "req")).toEqual({ status: "unknown", stale: true });
  });
});
