import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { maskCommandFull, showText } from "../approval-summary";

// BRA-236 round 8, D5: the invariant, written WITHOUT the production code (nothing of approval-shell is imported; only the function that is tested).
// Every masked range of a card must stand in one of three places:
//  (1) `AD=` : inside the assignment sequence at the very start of the string, and the command is a string (never argv),
//  (2) `--ad=`: the first program word (after that sequence) is on the allow-list, no bare `--` comes before the word,
//  (3) `?name=` / `&name=` inside a word that is a whole http(s) address (the A4 form, unchanged).
// In (1) and (2) the string has none of ; & | newline ` $ < > ( ) { }.
const SHELL0 = process.env.SHELL;
beforeEach(() => { process.env.SHELL = "/bin/zsh"; });
afterEach(() => { if (SHELL0 === undefined) delete process.env.SHELL; else process.env.SHELL = SHELL0; });

const M = "«redacted»";
const PROGRAM_LIST = new Set("curl wget http https gh glab aws gcloud az doctl heroku vercel netlify stripe supabase firebase npm pnpm yarn pip pip3 twine psql mysql mongosh redis-cli terraform helm sentry-cli".split(" "));
const VALUE = /^[A-Za-z0-9_.+/=:@~-]+$/;
const FORBIDDEN = /[;&|\n`$<>(){}]/;
const SEQ = /^[ \t]*(?:(?:export|readonly|local|declare|typeset)[ \t]+)?(?:[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_.+/=:@~-]*[ \t]+)*$/;
const ASSIGN_HEAD = /^[ \t]*(?:[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_.+/=:@~-]*[ \t]+)*/;

function allowedAt(orig: string, shown: string, pos: number): boolean {
  const before = shown.slice(0, pos);
  const ws = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\t"), before.lastIndexOf(";"), before.lastIndexOf("&"), before.lastIndexOf("|"), before.lastIndexOf("("), before.lastIndexOf(")"), before.lastIndexOf("<"), before.lastIndexOf(">")) + 1;
  const word = before.slice(ws), prior = before.slice(0, ws);
  if (/^["']?https?:\/\/\S*[?&][A-Za-z0-9_.-]+=["']?$/.test(word)) return true; // (3)
  if (FORBIDDEN.test(orig)) return false;
  if (/^[A-Za-z_][A-Za-z0-9_]*=$/.test(word)) return SEQ.test(prior); // (1)
  if (/^["']?--[A-Za-z][A-Za-z0-9-]*=["']?$/.test(word)) { // (2)
    const rest = shown.slice(ASSIGN_HEAD.exec(shown)![0].length);
    const program = rest.split(/[ \t]+/)[0];
    if (!PROGRAM_LIST.has(program)) return false;
    return !/(^|[ \t])--(?=$|[ \t])/.test(prior);
  }
  return false;
}

/** `shown` = the original as the card writes it. Returns a problem or null. */
function tiles(orig: string, shown: string, masked: string): string | null {
  const parts = masked.split(M);
  if (parts.length === 1) return masked === shown ? null : "no mask but the text differs";
  if (!shown.startsWith(parts[0])) return "head differs";
  let pos = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    let ok = -1;
    for (let idx = pos + 1; idx <= shown.length; idx++) {
      const skipped = shown.slice(pos, idx);
      if (!shown.startsWith(part, idx)) continue;
      if (i === parts.length - 1 && idx + part.length !== shown.length) continue;
      if (!VALUE.test(skipped.replace(/["']/g, "")) && !VALUE.test(skipped)) continue;
      if (!allowedAt(orig, shown, pos)) continue;
      ok = idx; break;
    }
    if (ok < 0) return `part ${i} does not tile`;
    pos = ok + part.length;
  }
  return pos === shown.length ? null : "tail differs";
}

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const HEADS = ["", "", "TOKEN=abc ", "A_KEY=def ", "export TOKEN=abc ", "X=1 ", "  ", "TOKEN=abc A_KEY=def "];
const PROGRAMS = ["curl", "gh", "npm", "psql", "time", "timeout 5", "noglob", "script -q /dev/null", "flock /tmp/l", "mytool", "./run", "/usr/bin/curl", "env", "nice", "sudo", "sh -c", "'curl'", "tool-" + "b".repeat(40), "x"];
const ARGS = ["--token=abc", "--api-key=xyz", "--password=pw/1", "--auth-sock=a", "--key=abc", "--key-loader=a", "--client-secret=s", "-x", "--", "y", "--token=abc/run", "https://h/p?token=abc", "TOKEN=abc", "--pass='abc'", "--keyboard=us"];
const TAILS = ["", "", "", "; id", " && ls", " | cat", " & ", "\nx", " `x`", " $(x)", " $X", " > f", " < f", " (x)", " {a,b}"];

function generate(next: () => number): string {
  const pick = <T,>(a: T[]): T => a[Math.floor(next() * a.length)];
  const n = 1 + Math.floor(next() * 3);
  const args = Array.from({ length: n }, () => pick(ARGS)).join(" ");
  return `${pick(HEADS)}${pick(PROGRAMS)} ${args}${pick(TAILS)}`;
}

describe("r8 · D5: the invariant, independent of the production code", () => {
  const run = (seed: number, count: number): void => {
    const next = rng(seed);
    for (let i = 0; i < count; i++) {
      const cmd = generate(next);
      const shown = showText(cmd);
      const problem = tiles(cmd, shown, maskCommandFull(cmd).text);
      expect(problem, JSON.stringify(cmd)).toBeNull();
    }
  };
  it("5000 commands, fixed seed", () => run(20261206, 5000));
  it("2000 commands, random seed (printed on failure)", () => {
    const seed = Math.floor(Math.random() * 2 ** 31);
    try { run(seed, 2000); } catch (e) { throw new Error(`seed ${seed}: ${(e as Error).message}`); }
  });
  it("the oracle sees a mask where it must not stand (it is not a tautology)", () => {
    for (const bad of ["time --token=abc/run x", "TOKEN=rm; $TOKEN x", "mytool --api-key=abc"]) {
      expect(tiles(bad, showText(bad), bad.replace(/=([^ ;]+)/, `=${M}`)), bad).not.toBeNull();
    }
    expect(tiles("curl --token=abc x", "curl --token=abc x", `curl --token=${M} x`)).toBeNull();
  });
});
