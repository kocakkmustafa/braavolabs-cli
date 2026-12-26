import { randomUUID } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { ApiError, apiFetch } from "../client";
import { LOCALES, setLocale, t } from "../locale";
import { requestRows } from "../locale-request";
import { fateOf, lostWords, neverArrived, outcomeOf, refusalWords, withRunOutcome } from "../request-words";
import { listStops } from "../scope-stop";

const closers: (() => void)[] = [];
const closeAll = () => { for (const close of closers.splice(0)) close(); };
afterEach(() => { setLocale("en"); closeAll(); });
async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const cfg = (apiUrl: string) => ({ apiUrl, token: randomUUID(), refreshToken: randomUUID(), allowCustomHost: true });
const failure = (apiUrl: string, o: { method?: string; timeoutMs?: number } = {}): Promise<unknown> =>
  apiFetch("/x", { cfg: cfg(apiUrl), method: "POST", body: {}, save: () => {}, ...o }).then(() => { throw new Error("no error"); }, (e: unknown) => e);
const cut: RequestListener = req => { req.socket.destroy(); };

// Real sockets: what counts is what this version of Node really throws.
it("a closed port: certainly not sent, in words with the host", async () => {
  const url = await serve(() => {});
  closeAll();
  const error = await failure(url);
  expect(neverArrived(error)).toBe(true);
  expect(fateOf(error)).toBe("not_sent");
  expect(lostWords(error)).toBe(`The server could not be reached (${new URL(url).host}, ECONNREFUSED). Check the connection and try again. The request was not carried out.`);
});
it("a connection that breaks after the request arrived: not known", async () => {
  let got = 0;
  const error = await failure(await serve((req, res) => { got++; cut(req, res); }));
  expect(got).toBe(1);
  expect(neverArrived(error)).toBe(false);
  expect(fateOf(error)).toBe("unknown");
  expect(lostWords(error)).toMatch(/broke before an answer came .*It is not known whether the request arrived\./);
});
it("an answer that breaks off, a time limit and an answer nobody can read: not known", async () => {
  const broken = await failure(await serve((_req, res) => { res.writeHead(200, { "content-length": "50" }); res.write("{"); setTimeout(() => res.destroy(), 20); }));
  expect(fateOf(broken)).toBe("unknown");
  expect(lostWords(broken)).toContain("It is not known");
  expect(fateOf(await failure(await serve(() => {}), { timeoutMs: 100 }))).toBe("unknown");
  expect(fateOf(await failure(await serve((_req, res) => { res.end("<html>"); })))).toBe("unknown");
});
it.each([[400, "refused"], [403, "refused"], [409, "refused"], [429, "refused"], [408, "unknown"], [499, "unknown"], [500, "unknown"], [502, "unknown"], [504, "unknown"]])(
  "status %i is %s", async (status, state) => {
    expect(fateOf(await failure(await serve((_req, res) => { res.statusCode = status; res.end("{}"); })))).toBe(state);
  });
it("a sign-in that cannot be renewed because the line broke: the request itself was refused", async () => {
  const error = await failure(await serve((req, res) => {
    if (req.url === "/auth/refresh") return cut(req, res);
    res.statusCode = 401; res.end("{}");
  }));
  expect(fateOf(error)).toBe("refused");
  expect(lostWords(error)).toContain("The request was not carried out.");
});
it("sent a second time after a renewed sign-in: not known again when that one is lost", async () => {
  let tries = 0;
  const error = await failure(await serve((req, res) => {
    if (req.url === "/auth/refresh") return void res.end(JSON.stringify({ token: randomUUID(), refreshToken: randomUUID() }));
    if (++tries === 2) return cut(req, res);
    res.statusCode = 401; res.end("{}");
  }));
  expect(tries).toBe(2);
  expect(fateOf(error)).toBe("unknown");
});
it("reading only: try again, and no word about something that may have happened", async () => {
  const url = await serve(cut);
  const read = await apiFetch("/x", { cfg: cfg(url) }).catch((e: unknown) => e);
  expect(lostWords(read)).toMatch(/Try again\.$/);
  expect(lostWords(read)).not.toContain("not known");
});
it("every address has to be refused before the request counts as not sent", () => {
  const all = (...errors: object[]) => neverArrived(new TypeError("fetch failed", { cause: Object.assign(new AggregateError(errors), { code: "ECONNREFUSED" }) }));
  expect(all({ code: "ECONNREFUSED" }, { code: "ETIMEDOUT", syscall: "connect" })).toBe(true);
  expect(all({ code: "ECONNREFUSED" }, { code: "ECONNRESET", syscall: "read" })).toBe(false);
  expect(neverArrived(new TypeError("fetch failed"))).toBe(false);
});
it("an error of the program itself is not a lost connection", () => {
  expect(lostWords(new TypeError("x is not a function"))).toBeNull();
  expect(lostWords(new ApiError(500, "fetch failed"))).toBeNull();
});
it("a run nobody knows about is never called not started", () => {
  expect(outcomeOf(withRunOutcome(new TypeError("fetch failed")))!.said).toContain("not known");
  expect(outcomeOf(withRunOutcome(new Error("?")))!.said).toContain("not known");
});
it("the state of the global Stop names the lost line in the person's language", async () => {
  setLocale("tr");
  const error = await listStops({ cfg: cfg(await serve(cut)) }).catch((e: unknown) => e) as Error;
  expect(error.message).toContain("Yanıt gelmeden sunucu bağlantısı koptu");
  expect(error.message).not.toContain("fetch failed");
});
it("a refusal known by code is said in the person's language, any other text stays", () => {
  const seat = new ApiError(403, "You need a seat in this team to start runs.", "SEAT_REQUIRED");
  setLocale("de");
  expect(refusalWords(seat)).toBe(t("You need a seat in this team for this. Ask a workspace admin for one."));
  expect(refusalWords(seat)).not.toContain("You");
  expect(refusalWords(new ApiError(400, "model-x is gone", "MODEL_NOT_OFFERED"))).toMatch(/bietet dieses Modell nicht mehr an.*\n {2}model-x is gone$/);
  expect(refusalWords(new ApiError(404, "Pipeline not found"))).toBe("Pipeline not found");
  expect(refusalWords(new ApiError(409, "Something new", "NEW_CODE"))).toBe("Something new");
  setLocale("en");
  expect(refusalWords(seat)).toBe(seat.message);
});
it("every row is written in all languages with the same places", () => {
  const places = (s: string) => (s.match(/\{\d\}/g) ?? []).sort().join();
  for (const row of requestRows) {
    expect(row, row[0]).toHaveLength(LOCALES.length);
    for (const text of row) expect(places(text), text).toBe(places(row[0]));
    // One-word kinds and "Pipeline {0}" may be the same in two languages; a sentence may not be left in English.
    if (row[0].split(" ").length > 3) expect(row.slice(1), row[0]).not.toContain(row[0]);
  }
});
