import { afterEach, describe, expect, it } from "vitest";
import { TurnLog, maskCommandDetail, maskCommandFull, renderApprovalCard, renderApprovalSummary, showText } from "../approval-summary";
import { redactKeeping } from "../../forge/relay-protocol";
import { setLocale } from "../../forge/locale";

// BRA-236 round 6 (r9: the masking tests of this file were removed with the masking; what is left: nothing is added to the card command, the relay range, test-result state).
afterEach(() => setLocale("en"));

const full = (c: string): string => maskCommandFull(c).text;
const card = (command: string): string => renderApprovalSummary(new TurnLog().summaryFor({ kind: "execute", toolCallId: "x", title: "x", rawInput: { command } }));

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

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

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
  it("ORTA-2: a job started in the background by other routes keeps later results unknown", () => {
    for (const command of ["bash -c 'sleep 9 &'", "tmux new -d ./w.sh", "screen -dm ./w.sh", "systemd-run ./w.sh", "coproc ./w.sh", "launchctl load x", "sh -c \"(sleep 9; sed -i s/a/b/ f) & \""]) {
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
