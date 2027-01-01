import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiError } from "../client";
import { EXIT } from "../exit-codes";
import {
  approvalMatches,
  explainStartRefusal,
  obtainCostConsent,
  offerValue,
  parseCostQuote,
  parseRunBudget,
  quoteExpired,
  renderOffer,
  runCostConsentEnabled,
} from "../run-cost-consent";

const ID = "a".repeat(64);
const verified = {
  status: "verified",
  upperBoundUsd: "1.500000",
  taskBudgetUsd: "1.500000",
  enforcedBy: "provider-spend-cap",
  unverifiedReasons: [],
  quoteId: ID,
};
const unverified = {
  status: "unverified",
  upperBoundUsd: null,
  taskBudgetUsd: "2.000000",
  enforcedBy: null,
  unverifiedReasons: ["spend-cap-off", "provider-proxy-base-url"],
  quoteId: ID,
};
const unbounded = {
  status: "unbounded",
  upperBoundUsd: null,
  taskBudgetUsd: null,
  enforcedBy: null,
  unverifiedReasons: [],
  quoteId: ID,
};

describe("parseCostQuote", () => {
  it("accepts the three server shapes", () => {
    expect(parseCostQuote({ quote: verified }).upperBoundUsd).toBe("1.500000");
    expect(parseCostQuote({ quote: unverified }).upperBoundUsd).toBeNull();
    expect(parseCostQuote({ quote: unbounded }).upperBoundUsd).toBeNull();
  });
  it.each([
    [{}],
    [{ quote: { ...verified, upperBoundUsd: null } }],
    [{ quote: { ...verified, upperBoundUsd: "0" } }],
    [{ quote: { ...verified, upperBoundUsd: 1.5 } }],
    [{ quote: { ...unverified, upperBoundUsd: "0.000000" } }],
    [{ quote: { ...unverified, unverifiedReasons: [] } }],
    [{ quote: { ...verified, quoteId: "x" } }],
    [{ quote: { ...verified, status: "free" } }],
  ])("refuses a malformed quote %j", (b) => {
    expect(() => parseCostQuote(b)).toThrow(ApiError);
  });
});

describe("validUntil", () => {
  it("ends the offer five minutes after it arrived, whatever the server's time says", () => {
    for (const validUntil of [undefined, "2020-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"]) {
      const q = parseCostQuote({ quote: { ...verified, ...(validUntil ? { validUntil } : {}) } }, 1_000);
      expect(quoteExpired(q, 1_000 + 299_999)).toBe(false);
      expect(quoteExpired(q, 1_000 + 300_000)).toBe(true);
    }
  });
  it.each([null, "", 1, "soon", "2026-12-23", "2026-12-23T10:00:00", "2026-02-31T10:00:00Z", "2026-13-01T10:00:00Z"])(
    "refuses the quote on %j",
    (validUntil) => {
      expect(() => parseCostQuote({ quote: { ...verified, validUntil } })).toThrow(ApiError);
    },
  );
});

describe("parseRunBudget", () => {
  it.each([
    ["5", 5],
    ["2.50", 2.5],
    ["0.000001", 0.000001],
    ["1.005", 1.005],
    ["1234567.123456", 1234567.123456],
  ])("takes %s", (text, maxUsd) => {
    expect(parseRunBudget(text)).toEqual({ maxUsd });
  });
  it.each([
    "",
    "0",
    "0.000000",
    "-1",
    "+1",
    "1.0000001",
    "1,5",
    ".5",
    "1.",
    "1e3",
    "0x5",
    "007",
    " 1",
    "$5",
    "NaN",
    "999999999999.999999",
  ])("refuses %j", (text) => {
    expect(parseRunBudget(text)).toBeNull();
  });
});

describe("offer text and matching", () => {
  it("never prints unknown as zero", () => {
    for (const q of [unverified, unbounded]) {
      const text = renderOffer(parseCostQuote({ quote: q }), "p1").join("\n");
      expect(text).toContain("unknown");
      expect(text).not.toMatch(/\$0|0\.000000|\bfree\b/);
    }
    const reasons = renderOffer(parseCostQuote({ quote: unverified }), "p1").join("\n");
    expect(reasons).toContain("The spend cap is off, so the budget is only checked between steps.");
    expect(reasons).toContain("A provider uses its own proxy address that we cannot price.");
    expect(renderOffer(parseCostQuote({ quote: verified }), "p1").join("\n")).toContain("$1.500000 (verified");
  });
  it("matches only the exact value", () => {
    const v = parseCostQuote({ quote: verified }),
      u = parseCostQuote({ quote: unbounded });
    expect(offerValue(v)).toBe("1.500000");
    expect(offerValue(u)).toBe("unknown-unbounded");
    expect(approvalMatches(v, "1.500000")).toBe(true);
    expect(approvalMatches(v, "$1.500000")).toBe(true);
    for (const w of ["1.5", "1.500001", "0.000000", "unknown", "", "y", "yes"])
      expect(approvalMatches(v, w)).toBe(false);
    expect(approvalMatches(u, "unknown-unbounded")).toBe(true);
    for (const w of ["unknown", "0", "0.000000", "1.500000", "yes", ""]) expect(approvalMatches(u, w)).toBe(false);
  });
});

describe("obtainCostConsent", () => {
  const io = (q: unknown, extra: Record<string, unknown> = {}) =>
    ({
      pipelineId: "p1",
      fetchQuote: async () => ({ quote: q }),
      print: () => {},
      approveFlag: undefined,
      ...extra,
    }) as Parameters<typeof obtainCostConsent>[0];
  it("returns exactly the offered value on a typed match", async () => {
    await expect(obtainCostConsent(io(verified, { ask: async () => "1.500000" }))).resolves.toEqual({
      quoteId: ID,
      upperBoundUsd: "1.500000",
    });
    await expect(obtainCostConsent(io(unbounded, { ask: async () => "unknown-unbounded" }))).resolves.toEqual({
      quoteId: ID,
      upperBoundUsd: null,
    });
  });
  it("refuses on mismatch, bare flag, and no terminal", async () => {
    await expect(obtainCostConsent(io(verified, { ask: async () => "2.000000" }))).rejects.toThrow(/does not match/);
    await expect(obtainCostConsent(io(verified, { approveFlag: true }))).rejects.toThrow(/exact value/);
    await expect(obtainCostConsent(io(unbounded, {}))).rejects.toThrow(/--approve-cost unknown-unbounded/);
    await expect(obtainCostConsent(io(unbounded, { approveFlag: "0.000000" }))).rejects.toThrow(/does not match/);
  });
  it("an offer that expires while the person answers starts nothing", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const slow = async () => {
      clock.mockReturnValue(start + 300_000);
      return "1.500000";
    };
    try {
      await expect(obtainCostConsent(io(verified, { ask: slow }))).rejects.toThrow(/has expired/);
    } finally {
      clock.mockRestore();
    }
  });
  it("script flag carries the value", async () => {
    await expect(obtainCostConsent(io(verified, { approveFlag: "1.500000" }))).resolves.toMatchObject({
      upperBoundUsd: "1.500000",
    });
  });
});

it("flag is OFF unless exactly 1", () => {
  expect(runCostConsentEnabled({})).toBe(false);
  expect(runCostConsentEnabled({ BRAAVO_RUN_COST_CONSENT: "true" })).toBe(false);
  expect(runCostConsentEnabled({ BRAAVO_RUN_COST_CONSENT: "1" })).toBe(true);
});

it("explains a stale offer, passes other errors through", () => {
  const stale = explainStartRefusal(new ApiError(409, "Confirm the run's cost limit before starting."));
  expect(stale.message).toMatch(/Nothing was started/);
  const other = new ApiError(500, "boom");
  expect(explainStartRefusal(other)).toBe(other);
});

// ── compiled binary against a local server stub (no network, no real config) ──
let buildRoot: string, bin: string, preload: string;
beforeAll(() => {
  buildRoot = mkdtempSync(join(tmpdir(), "braavo-mal02-"));
  bin = join(buildRoot, "dist", "braavo.js");
  preload = join(buildRoot, "stub.cjs");
  copyFileSync(join(process.cwd(), "package.json"), join(buildRoot, "package.json"));
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(buildRoot, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const build = spawnSync(
    process.execPath,
    [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", join(buildRoot, "dist")],
    { cwd: process.cwd(), encoding: "utf8", timeout: 60000 },
  );
  expect(build.status, build.stdout + build.stderr).toBe(0);
  // Stub server: same consent rule as platform #792 (POST /cost-quote, costConsent on /run).
  writeFileSync(
    preload,
    `
const os = require("node:os"), fs = require("node:fs");
os.homedir = () => process.env.BRAAVO_TEST_HOME;
globalThis.fetch = async (url, init = {}) => {
  const path = new URL(String(url)).pathname;
  const body = init.body ? JSON.parse(init.body) : undefined;
  fs.appendFileSync(process.env.CALLS, JSON.stringify({ path, body }) + "\\n");
  const quote = JSON.parse(process.env.QUOTE);
  const send = (s, b) => new Response(JSON.stringify(b), { status: s });
  // FATE is what becomes of the request named by AT: "run" unless said otherwise.
  const fate = process.env.FATE;
  if (fate && path.endsWith("/" + (process.env.AT || "run"))) {
    if (/^[A-Z_]+$/.test(fate)) throw new TypeError("fetch failed", { cause: Object.assign(new Error(fate), { code: fate }) });
    if (fate === "hang") return new Promise((_, no) => {
      process.stderr.write("WAITING");
      setTimeout(() => {}, 20000);
      init.signal.addEventListener("abort", () => no(init.signal.reason));
    });
    if (fate === "html") return new Response("<html>", { status: 200 });
    if (fate === "empty") return send(201, {});
    const [status, code] = fate.split(" ");
    return send(Number(status), { error: "SERVER TEXT", ...(code ? { code } : {}) });
  }
  if (path.endsWith("/cost-quote")) return send(200, { quote, consentRequired: true });
  if (path.endsWith("/run")) {
    const c = body && body.costConsent;
    const current = process.env.STALE ? "f".repeat(64) : quote.quoteId;
    if (!c) return send(409, { error: "Confirm the run's cost limit before starting." });
    if (c.quoteId !== current || c.upperBoundUsd !== quote.upperBoundUsd) return send(409, { error: "Confirm the run's cost limit before starting." });
    return send(201, { id: "run-1" });
  }
  if (process.env.COMPARE && path.endsWith("/compare")) return send(202, { id: "s1", status: "PENDING" });
  return send(404, { error: "nope" });
};`,
  );
}, 90000);
afterAll(() => {
  if (buildRoot) rmSync(buildRoot, { recursive: true, force: true });
});

function fx() {
  const home = mkdtempSync(join(buildRoot, "home-"));
  mkdirSync(join(home, ".braavo"), { mode: 0o700 });
  writeFileSync(
    join(home, ".braavo", "config.json"),
    JSON.stringify({ apiUrl: "https://braavolabs.com/api/v1", token: "synthetic" }),
    { mode: 0o600 },
  );
  const calls = join(home, "calls.jsonl");
  const environment = (quote: unknown, env: Record<string, string>) => ({
    PATH: process.env.PATH,
    LANG: "C",
    TERM: "dumb",
    NO_COLOR: "1",
    BRAAVO_TEST_HOME: home,
    CALLS: calls,
    BRAAVO_NO_KEYCHAIN: "1",
    QUOTE: JSON.stringify(quote),
    ...env,
  });
  return {
    calls: () =>
      existsSync(calls)
        ? readFileSync(calls, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l))
        : [],
    run: (args: string[], quote: unknown, env: Record<string, string> = {}) =>
      spawnSync(process.execPath, ["--require", preload, bin, ...args], {
        cwd: home,
        encoding: "utf8",
        timeout: 15000,
        input: "",
        env: environment(quote, env),
      }),
    start: (args: string[], quote: unknown, env: Record<string, string> = {}) =>
      spawn(process.execPath, ["--require", preload, bin, ...args], { cwd: home, timeout: 15000, env: environment(quote, env) }),
  };
}
const ON = { BRAAVO_RUN_COST_CONSENT: "1" };
const last = (c: { path: string }) => c.path.split("/").pop();

describe("braavo run against the stub", () => {
  it("flag OFF: unchanged, no quote call, no costConsent", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes"], verified);
    expect(r.status).toBe(EXIT.API); // stub /run demands consent; the OFF path sends none
    expect(f.calls().map(last)).toEqual(["run"]);
    expect(f.calls()[0].body).toEqual({ input: {} });
  });
  it("verified: flag value approves exactly and is sent with the start", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes", "--approve-cost", "1.500000"], verified, ON);
    expect(r.status).toBe(EXIT.OK);
    expect(r.stdout).toContain("Upper limit: $1.500000 (verified");
    expect(f.calls().map(last)).toEqual(["cost-quote", "run"]);
    expect(f.calls()[1].body).toEqual({ input: {}, costConsent: { quoteId: ID, upperBoundUsd: "1.500000" } });
  });
  it("mismatch refuses before any run request", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes", "--approve-cost", "1.5"], verified, ON);
    expect(r.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(r.stderr).toContain("does not match");
    expect(f.calls().map(last)).toEqual(["cost-quote"]);
  });
  it("no terminal and no flag refuses; unknown is never accepted as zero", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes"], unbounded, ON);
    expect(r.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(r.stdout).toContain("Upper limit: unknown");
    expect(r.stdout).not.toMatch(/\$0|0\.000000/);
    expect(f.calls()).toHaveLength(1);
    const g = fx();
    expect(g.run(["run", "p1", "--yes", "--approve-cost", "0.000000"], unbounded, ON).status).toBe(
      EXIT.CONFIRMATION_REQUIRED,
    );
    expect(g.calls()).toHaveLength(1);
  });
  it("unverified shows reasons; approving the word unknown sends null", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes", "--approve-cost", "unknown"], unverified, ON);
    expect(r.status).toBe(EXIT.OK);
    expect(r.stdout).toContain("NOT verified");
    expect(r.stdout).toContain("The spend cap is off, so the budget is only checked between steps.");
    expect(f.calls()[1].body.costConsent).toEqual({ quoteId: ID, upperBoundUsd: null });
  });
  it("stale offer is refused by the server and reported as not started", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes", "--approve-cost", "1.500000"], verified, { ...ON, STALE: "1" });
    expect(r.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(r.stderr).toContain("changed");
    expect(r.stdout).not.toContain("Run started");
  });
  it.each([
    ["de", "Angebot für das Kostenlimit", "stimmt nicht mit dem Angebot", "Das Kostenlimit hat sich geändert", "Ausführung gestartet"],
    ["tr", "maliyet sınırı teklifi", "eşleşmiyor", "Maliyet sınırı değişti", "Çalışma başlatıldı"],
    ["ar", "عرض حد التكلفة", "لا تطابق العرض", "تغيّر حد التكلفة", "بدأ التشغيل"],
  ])("the whole path in %s: offer, wrong word, no terminal, yes, 409", (lang, offer, differs, stale, started) => {
    const go = (args: string[], env = {}) => {
      const f = fx();
      return { f, r: f.run(["--lang", lang, "run", "p1", "--yes", ...args], verified, { ...ON, ...env }) };
    };
    const wrong = go(["--approve-cost", "no"]);
    expect(wrong.r.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(wrong.r.stderr).toContain(differs);
    expect(wrong.f.calls().map(last)).toEqual(["cost-quote"]);
    const nobody = go([]);
    expect(nobody.r.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(nobody.r.stderr).toContain("--approve-cost 1.500000");
    const yes = go(["--approve-cost", "1.500000"]);
    expect(yes.r.status).toBe(EXIT.OK);
    expect(yes.r.stdout).toContain(started);
    const late = go(["--approve-cost", "1.500000"], { STALE: "1" });
    expect(late.r.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(late.r.stderr).toContain(stale);
    for (const { r } of [wrong, nobody, yes, late]) {
      expect(r.stdout).toContain(offer);
      expect(r.stdout).toContain("$1.500000");
      expect(r.stdout + r.stderr).not.toMatch(/Cost|Upper|Nothing|Type|match|Run started/);
    }
  }, 60_000);
  const YES = ["run", "p1", "--yes", "--approve-cost", "1.500000"];
  const NOT = "The run was not started.";
  const UNKNOWN = "It is not known whether the run was started. Look at the list of runs before you say yes again: braavo runs";
  const flat = (text: string) => text.replace(/\s+/g, " ");
  it.each([
    ["ECONNREFUSED", NOT, EXIT.GENERAL], ["ENOTFOUND", NOT, EXIT.GENERAL], ["UND_ERR_CONNECT_TIMEOUT", NOT, EXIT.GENERAL],
    ["ECONNRESET", UNKNOWN, EXIT.GENERAL], ["UND_ERR_SOCKET", UNKNOWN, EXIT.GENERAL], ["html", UNKNOWN, EXIT.GENERAL],
    ["empty", UNKNOWN, EXIT.API], ["500", UNKNOWN, EXIT.API], ["504", UNKNOWN, EXIT.API], ["408", UNKNOWN, EXIT.API],
    ["403 SEAT_REQUIRED", NOT, EXIT.API], ["429", NOT, EXIT.API], ["404", NOT, EXIT.NOT_FOUND], ["401", NOT, EXIT.AUTH],
  ])("after a yes, %s: the person hears what became of the run", (fate, said, status) => {
    for (const [args, env] of [[YES, ON], [YES.slice(0, 3), {}]] as const) { // with and without the switch
      const f = fx();
      const r = f.run([...args], verified, { ...env, FATE: fate });
      expect(r.status).toBe(status);
      expect(flat(r.stderr)).toContain(said);
      expect(r.stderr).not.toContain(said === NOT ? "not known" : "not started");
      expect(r.stderr).not.toContain("fetch failed");
      expect(r.stdout).not.toContain("Run started");
      expect(f.calls().map(last).filter(c => c === "run")).toHaveLength(1);
    }
  }, 60_000);
  it.each(["ECONNRESET", "500", "403"])("no offer (%s): nobody said yes, so nothing was started", fate => {
    const f = fx();
    const r = f.run(YES, verified, { ...ON, FATE: fate, AT: "cost-quote" });
    expect(flat(r.stderr)).toContain(NOT);
    expect(r.stderr).not.toContain("not known");
    expect(f.calls().map(last)).toEqual(["cost-quote"]);
  }, 60_000);
  it.each([
    ["de", "nicht bekannt, ob die Ausführung", "nicht gestartet", "Platz in diesem Team", "Die Meldung des Servers:"],
    ["tr", "başlayıp başlamadığı bilinmiyor", "başlatılmadı", "bir koltuğunuz", "Sunucunun iletisi:"],
    ["ar", "لا يُعرف ما إذا كان التشغيل قد بدأ", "لم يبدأ التشغيل", "مقعد في هذا الفريق", "رسالة الخادم:"],
  ])("the same in %s, without English", (lang, unknown, not, seat, said) => {
    const go = (fate: string) => flat(fx().run(["--lang", lang, ...YES], verified, { ...ON, FATE: fate }).stderr);
    const lost = go("ECONNRESET"), closed = go("ECONNREFUSED"), refused = go("403 SEAT_REQUIRED");
    expect(lost).toContain(unknown);
    expect(closed).toContain(not);
    expect(refused).toContain(not);
    expect(refused).toContain(seat);
    expect(lost + closed + refused).not.toMatch(/SERVER TEXT|server|run was|known|fetch|reached/);
    expect(go("404")).toContain(`API 404: ${said} SERVER TEXT`); // no code: the server's own text, named as such
  }, 60_000);
  it("--json: nothing on stdout, the refusal as the server wrote it, and still what became of the run", () => {
    const r = fx().run(["--lang", "de", ...YES, "--json"], verified, { ...ON, FATE: "403 SEAT_REQUIRED" });
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("API 403: SERVER TEXT");
    expect(flat(r.stderr)).toContain("Die Ausführung wurde nicht gestartet.");
  });
  // On Windows no program can send another one a Ctrl-C: `kill` ends it at once, whatever the signal.
  it.skipIf(process.platform === "win32")("Ctrl-C while the start is on its way: not known, exit 130", async () => {
    const child = fx().start(YES, verified, { ...ON, FATE: "hang" });
    let err = "", asked = false;
    child.stderr.on("data", d => {
      err += d;
      if (!asked && err.includes("WAITING")) { asked = true; child.kill("SIGINT"); }
    });
    expect(await new Promise(resolve => child.on("close", resolve))).toBe(EXIT.INTERRUPTED);
    expect(flat(err)).toContain(UNKNOWN);
  }, 30_000);
  it("any other command says it in words too", () => {
    const r = fx().run(["runs"], verified, { FATE: "ECONNRESET", AT: "runs" });
    expect(r.status).toBe(EXIT.GENERAL);
    expect(flat(r.stderr)).toContain("The connection to the server broke before an answer came (braavolabs.com, ECONNRESET). Try again.");
  });
  it("a comparison that is already running is never advised to be started again", () => {
    const f = fx();
    const r = f.run(["ask", "why", "--company", "c1"], verified, { FATE: "ECONNRESET", AT: "s1", COMPARE: "1" });
    expect(f.calls().map(last)).toEqual(["compare", "s1"]);
    expect(flat(r.stderr)).toContain("Research may still be running; cancel explicitly: braavo cancel s1 --yes");
    expect(r.stderr).not.toMatch(/try again/i);
  });
  it("a budget-less offer is not approved by the plain word unknown", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes", "--approve-cost", "unknown"], unbounded, ON);
    expect(r.status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(f.calls().map(last)).toEqual(["cost-quote"]);
    const g = fx();
    expect(g.run(["run", "p1", "--yes", "--approve-cost", "unknown-unbounded"], unbounded, ON).status).toBe(EXIT.OK);
  });
  it("flag OFF: --approve-cost is refused, not silently ignored", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes", "--approve-cost", "1.500000"], verified);
    expect(r.status).toBe(EXIT.USAGE);
    expect(f.calls()).toEqual([]);
  });
  it("bare --approve-cost and a malformed quote never reach /run", () => {
    const f = fx();
    expect(f.run(["run", "p1", "--yes", "--approve-cost"], verified, ON).status).toBe(EXIT.CONFIRMATION_REQUIRED);
    expect(f.calls().map(last)).toEqual(["cost-quote"]);
    const g = fx();
    expect(
      g.run(["run", "p1", "--yes", "--approve-cost", "0.000000"], { ...verified, upperBoundUsd: null }, ON).status,
    ).toBe(EXIT.API);
    expect(g.calls().map(last)).toEqual(["cost-quote"]);
  });
  it("--budget goes unchanged into the quote and the start", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes", "--budget", "1.50", "--approve-cost", "1.500000"], verified, ON);
    expect(r.status).toBe(EXIT.OK);
    expect(f.calls().map((c) => c.body)).toEqual([
      { budget: { maxUsd: 1.5 } },
      { input: {}, budget: { maxUsd: 1.5 }, costConsent: { quoteId: ID, upperBoundUsd: "1.500000" } },
    ]);
  });
  it("an invalid, bare, repeated or joined --budget sends nothing", () => {
    for (const bad of [
      ["--budget", "0"],
      ["--budget", "1.0000001"],
      ["--budget"],
      ["--budget=5"],
      ["--budget", "1", "--budget", "2"],
    ]) {
      const f = fx();
      const r = f.run(["run", "p1", "--yes", "--approve-cost", "1.500000", ...bad], verified, ON);
      expect(r.status, bad.join(" ")).toBe(EXIT.USAGE);
      expect(r.stderr).toContain("nothing was started");
      expect(f.calls()).toEqual([]);
    }
  });
  it("flag OFF: --budget is refused, not silently ignored", () => {
    const f = fx();
    expect(f.run(["run", "p1", "--yes", "--budget", "2"], verified).status).toBe(EXIT.USAGE);
    expect(f.calls()).toEqual([]);
  });
  it("a computer clock that runs ahead does not block an approval", () => {
    const f = fx();
    const old = { ...verified, validUntil: new Date(Date.now() - 1000).toISOString() };
    const r = f.run(["run", "p1", "--yes", "--approve-cost", "1.500000"], old, ON);
    expect(r.status).toBe(EXIT.OK);
    expect(f.calls().map(last)).toEqual(["cost-quote", "run"]);
  });
  it("--json keeps stdout clean JSON, offer goes to stderr", () => {
    const f = fx();
    const r = f.run(["run", "p1", "--yes", "--approve-cost", "1.500000", "--json"], verified, ON);
    expect(r.status).toBe(EXIT.OK);
    expect(JSON.parse(r.stdout)).toEqual({ id: "run-1" });
    expect(r.stderr).toContain("Upper limit");
  });
});
