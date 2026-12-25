import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAIProvider, LOCAL_PROVIDERS, type ChatToolCall, type StreamEvent } from "../core/providers";
import { ProviderHttpError } from "../core/stream";
import { DEFAULT_INFERENCE_TIMEOUT_MS } from "../forge/request-scope";
import { dateText, moneyText, t } from "../forge/locale";
import { checkBudgets } from "./budget";
import { worstCaseTokens } from "./call-holds";
import type { Confirm } from "./gateway-confirm";
import type { PersonAnswer, PersonCheck } from "./gateway-person";
import type { Access, AccessCall, AccessStore, EndedWhy } from "./gateway-store";
import { anthropic, openai, providerFields, WireError, type Problem, type Wire, type WireCall, type WireResult, type WireStream } from "./gateway-wire";
import { priceFor, usdFor } from "./pricing";
import { DEFAULT_MAX_TOKENS, goalProvider, prepareCall, refusedUnbilled, SpendHoldRefused, type CallGate, type CallOutcome, type CallSize, type ProviderDeps, type UsageSink } from "./provider";
import type { RunRegistry } from "./runs";
import { held } from "./spend-holds";
import type { DaemonStore } from "./store";
import type { Account } from "./usage-outbox";

/**
 * EK1-06: an address on this computer where another tool uses the models of the company with a token of its own
 * (docs/local-address.md). OFF unless BRAAVO_LOCAL_ADDRESS=1: then no port is opened and no file is made.
 *
 * It is a second listener of the daemon and nothing more: the call goes through `prepareCall` and `held` like every other
 * call here, so keys, masking, the company's budget, the platform's reservation and Stop are the ones that exist already.
 * The token opens three paths, all about models. The daemon's own API knows nothing of it and has another port.
 */
export const LOCAL_ADDRESS_PORT = 47318;
export const MAX_DAYS = 90;
export const DEFAULT_DAYS = 30;
export const MAX_LIMIT_USD = 10_000;
export const DEFAULT_LIMIT_USD = 5;
const MAX_MODELS = 10;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const CALLS_AT_ONCE = 8;
const WATCH_MS = 1_000;
const SWEEP_MS = 30_000;
const DAY_MS = 86_400_000;

export class LocalAddressError extends Error { constructor(readonly status: number, message: string, readonly code: string) { super(message); } }
/** A refusal for the tool, before or in the middle of an answer. */
class Refused extends Error { constructor(readonly kind: Problem, message: string) { super(message); } }

export interface AccessView {
  id: string; name: string; companyId: string; companyName: string | null; models: string[]; limitUsd: number; spentUsd: number; calls: number;
  createdAt: string; expiresAt: string; lastUsedAt: string | null; state: "live" | "expired" | "ended"; endedWhy: EndedWhy | null;
}
export interface CallView { at: string; model: string; usd: number; state: AccessCall["state"]; inputTokens: number | null; outputTokens: number | null }
export interface GiveInput { name: unknown; models: unknown; limitUsd?: unknown; days?: unknown; companyId?: unknown }

export interface LocalAddressDeps {
  store: DaemonStore; access: AccessStore; runs: RunRegistry; person: PersonCheck; confirm: Confirm;
  keys: ProviderDeps["keys"];
  account(): Account | null;
  /** The platform's gate; always on here, whatever BRAAVO_SPEND_HOLDS says. */
  gateFor(companyId: string): CallGate | undefined;
  usageFor?(companyId: string): UsageSink | undefined;
  /** The platform's id of a local company, when it is linked for this account. */
  platformCompany?(companyId: string): string | undefined;
  /** The id of this computer when it is enrolled for the account; throws when it cannot be read. */
  computerId?(): Promise<string | undefined>;
  notify?(title: string, body: string): void;
  onChange?(companyId: string): void;
  fetchImpl?: typeof fetch;
  anthropicClient?: ProviderDeps["anthropicClient"];
  port?: number; timeoutMs?: number; watchMs?: number; now?: () => Date;
}

/** One call that runs now. */
interface Running { accessId: string; cut(refused: Refused): void }

const micros = (usd: number) => Math.max(0, Math.ceil(usd * 1e6 - 1e-6)); // the rounding of a product of prices never adds a unit
const free = (provider: string, model: string) => LOCAL_PROVIDERS.has(provider as never) && !/cloud/i.test(model);
const split = (id: string) => { const at = id.indexOf("/"); return { provider: id.slice(0, at), model: id.slice(at + 1) }; };
const isObject = (json: string): boolean => { try { const v: unknown = JSON.parse(json); return typeof v === "object" && v !== null && !Array.isArray(v); } catch { return false; } };

export class LocalAddress {
  readonly server: Server;
  private readonly running = new Set<Running>();
  private readonly now: () => Date;
  private asking = false;
  private closing = false;
  private readonly over = new AbortController();
  private port = 0;
  private sweeper?: NodeJS.Timeout;

  constructor(private readonly d: LocalAddressDeps) {
    this.now = d.now ?? (() => new Date());
    this.server = createServer({ requestTimeout: 60_000, headersTimeout: 10_000 }, (req, res) => { void this.handle(req, res); });
    this.server.maxConnections = 64;
  }

  /** Always this port: the tools keep the address. A port in use is an error, never another port. */
  async listen(): Promise<number> {
    this.d.access.settleCrashed();
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.d.port ?? LOCAL_ADDRESS_PORT, "127.0.0.1", () => { this.server.off("error", reject); resolve(); });
    });
    this.port = (this.server.address() as { port: number }).port;
    this.sweeper = setInterval(() => { try { this.sweep(); } catch { /* the next call asks again */ } }, SWEEP_MS);
    this.sweeper.unref();
    return this.port;
  }
  get address(): string | null { return this.port ? `http://127.0.0.1:${this.port}` : null; }

  async close(): Promise<void> {
    this.closing = true; // a request whose body is still arriving starts nothing any more
    this.over.abort(); // a question of the system that still stands is taken away, else the daemon waits for its answer
    clearInterval(this.sweeper);
    for (const call of [...this.running]) call.cut(this.refusal("stopped"));
    const closed = new Promise<void>(resolve => { if (this.port) this.server.close(() => resolve()); else resolve(); });
    for (let i = 0; i < 100 && this.running.size; i++) await new Promise(resolve => setTimeout(resolve, 100)); // the amounts are written first; giving a reservation back can take 8.5 s
    await new Promise(resolve => setImmediate(resolve)); // the company's row of a cut call is written one turn after its end (call-holds.ts)
    this.server.closeAllConnections();
    await closed;
    this.d.access.close();
  }

  // ─── What the person does (daemon API, never the address itself) ───────

  list(): AccessView[] { return this.d.access.list().map(a => this.view(a)); }
  calls(id: string): CallView[] {
    if (!this.d.access.get(id)) throw new LocalAddressError(404, t("There is no such access."), "NOT_FOUND");
    return this.d.access.calls(id).map(c => ({ at: c.at, model: `${c.provider}/${c.model}`, usd: c.micros / 1e6, state: c.state, inputTokens: c.inputTokens, outputTokens: c.outputTokens }));
  }

  /** The token is in this answer and nowhere else. */
  async give(input: GiveInput, asker?: AbortSignal): Promise<{ access: AccessView; token: string; address: string | null }> {
    const { store, access, person, confirm } = this.d;
    const signal = asker ? AbortSignal.any([asker, this.over.signal]) : this.over.signal;
    const left = () => new LocalAddressError(403, t("Not confirmed. Nothing was given."), "NOT_CONFIRMED"); // nobody is there to take the token
    if (signal.aborted) throw left();
    let leave!: () => void; const gone = new Promise<never>((_, reject) => { leave = () => reject(left()); }); gone.catch(() => undefined);
    const wrong = (message: string) => new LocalAddressError(400, message, "INVALID");
    const name = typeof input.name === "string" ? input.name.trim() : "";
    // The name stands in the system's question: nothing in it may hide or turn around text.
    if (!name || [...name].length > 60 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"“”„«»「」]/u.test(name)) throw wrong(t("Give the tool a name of 1 to 60 characters."));
    if (access.list().some(a => access.live(a) && a.name.toLowerCase() === name.toLowerCase())) throw new LocalAddressError(409, t("A tool with this name has access already. Take it back first, or choose another name."), "NAME_USED");
    const models = [...new Set(Array.isArray(input.models) ? input.models.map(m => this.model(m, wrong)) : [])];
    if (!models.length || models.length > MAX_MODELS) throw wrong(t("Name 1 to {0} models, for example {1}.", MAX_MODELS, "ANTHROPIC/claude-sonnet-5-5"));
    const limitUsd = input.limitUsd ?? DEFAULT_LIMIT_USD; const days = input.days ?? DEFAULT_DAYS;
    if (typeof limitUsd !== "number" || !(limitUsd >= 0.01 && limitUsd <= MAX_LIMIT_USD)) throw wrong(t("The spending limit must be between {0} and {1}.", moneyText(0.01), moneyText(MAX_LIMIT_USD)));
    if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > MAX_DAYS) throw wrong(t("The access lasts 1 to {0} days.", MAX_DAYS));
    const companies = store.listCompanies();
    const companyId = input.companyId === undefined && companies.length === 1 ? companies[0].id : input.companyId;
    const company = companies.find(c => c.id === companyId);
    if (!company) throw wrong(companies.length ? t("Choose the company that pays: --company <id>.") : t("There is no company on this computer yet. Create one first: braavo company init <name>"));
    const account = this.d.account();
    if (!account) throw new LocalAddressError(403, t("Sign in first: braavo login"), "SIGNED_OUT");
    if (store.stoppedAt()) throw new LocalAddressError(409, t("Everything is stopped on this computer. Resume first: braavo company resume"), "STOPPED");
    if (this.asking) throw new LocalAddressError(409, t("The computer is already asking for a confirmation. Answer it first."), "ASKING");
    this.asking = true; signal.addEventListener("abort", leave, { once: true });
    try {
      let computerId: string | undefined;
      try { computerId = await Promise.race([this.d.computerId?.(), gone]); }
      catch { if (signal.aborted) throw left(); throw new LocalAddressError(503, this.words("unreachable"), "UNREACHABLE"); }
      const ask = { account, platformCompanyId: this.d.platformCompany?.(company.id), computerId: computerId ?? null };
      this.allow(await Promise.race([person.may(ask), gone]));
      const until = new Date(this.now().getTime() + (days as number) * DAY_MS).toISOString();
      const said = await Promise.race([gone, confirm(t("let “{0}” spend up to {1} until {2} on: {3}", name, moneyText(limitUsd), dateText(until), models.join(", ")), signal)]);
      if (said === "unavailable") throw new LocalAddressError(501, t("Access can only be given where the system can ask for the password of the computer or a fingerprint. That is macOS for now, with a person at the screen."), "NO_CONFIRMATION");
      if (said !== "yes" || signal.aborted) throw left();
      // The question can stand for two minutes: what was true before it is asked again.
      if (store.stoppedAt() || !store.getCompany(company.id)) throw new LocalAddressError(409, t("Not confirmed. Nothing was given."), "CHANGED");
      this.allow(await Promise.race([person.may(ask), gone]));
      if (signal.aborted) throw left();
      const made = access.create({ name, companyId: company.id, models, limitMicros: Math.floor(limitUsd * 1e6 + 1e-6), expiresAt: until, account, computerId });
      store.activity({ companyId: company.id, actor: "user", verb: "local-access-given", objectType: "local-access", objectId: made.access.id, summary: `${name}: ${models.join(", ")}`.slice(0, 400) });
      this.d.onChange?.(company.id);
      return { access: this.view(made.access), token: made.token, address: this.address };
    } finally { this.asking = false; signal.removeEventListener("abort", leave); }
  }

  /** Works at once, also on an answer that is running. Without an id: every access. */
  end(why: EndedWhy, id?: string): number {
    const { access, store } = this.d;
    if (id !== undefined && !access.get(id)) throw new LocalAddressError(404, t("There is no such access."), "NOT_FOUND");
    const ending = access.list().filter(a => a.endedAt === null && (id === undefined || a.id === id));
    const count = access.end(why, id);
    for (const call of [...this.running]) if (id === undefined || call.accessId === id) call.cut(this.refusal("ended"));
    for (const a of ending) {
      if (store.getCompany(a.companyId)) store.activity({ companyId: a.companyId, actor: "user", verb: "local-access-ended", objectType: "local-access", objectId: a.id, summary: `${a.name}: ${why}` });
      this.d.onChange?.(a.companyId);
    }
    return count;
  }

  /** Someone signed out or in as somebody else, by whatever way: every access of the earlier account ends for good. */
  sweep(): void {
    for (const a of this.d.access.list()) {
      if (!this.d.access.live(a)) continue;
      const answer = this.d.person.account({ apiUrl: a.apiUrl, owner: a.owner });
      if (!answer.ok && answer.reason === "ended") this.end(answer.why, a.id);
    }
  }

  private model(value: unknown, wrong: (message: string) => Error): string {
    const id = typeof value === "string" ? value.trim() : ""; const at = id.indexOf("/");
    const provider = id.slice(0, Math.max(at, 0)).toUpperCase(); const model = id.slice(at + 1);
    if (!isAIProvider(provider) || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/.test(model)) throw wrong(t("Name 1 to {0} models, for example {1}.", MAX_MODELS, "ANTHROPIC/claude-sonnet-5-5"));
    const prepared = prepareCall({ provider, model }, { keys: this.d.keys });
    if (!prepared.ok) throw wrong(prepared.message);
    if (this.price(provider, model, 0) === null) throw wrong(t("The price of {0} is not known, so no spending limit could hold for it. Add it to {1} first.", `${provider}/${model}`, "~/.braavo/prices.json"));
    return `${provider}/${model}`;
  }
  /** Null: nobody knows what it costs. A "cloud" model behind a local runtime is billed upstream, so the 0 of local models is not its price. */
  private price(provider: string, model: string, inputTokens: number) {
    const set = this.d.store.priceOverrides[`${provider}/${model}`];
    if (LOCAL_PROVIDERS.has(provider as never) && !free(provider, model) && !set) return null;
    return priceFor(provider, model, inputTokens, this.d.store.priceOverrides);
  }
  private view(a: Access): AccessView {
    return { id: a.id, name: a.name, companyId: a.companyId, companyName: this.d.store.getCompany(a.companyId)?.name ?? null, models: a.models, limitUsd: a.limitMicros / 1e6, spentUsd: a.spentMicros / 1e6,
      calls: a.calls, createdAt: a.createdAt, expiresAt: a.expiresAt, lastUsedAt: a.lastUsedAt, state: a.endedAt ? "ended" : this.d.access.live(a) ? "live" : "expired", endedWhy: a.endedWhy };
  }
  private allow(answer: PersonAnswer): void {
    if (!answer.ok) throw new LocalAddressError(answer.reason === "unreachable" ? 503 : 403, this.words(answer.reason), answer.reason === "stopped" ? "WORK_STOPPED" : answer.reason.toUpperCase()); // STOPPED is the Stop of this computer, with another way out
  }

  // ─── What a tool gets ──────────────────────────────────────────────────

  private words(reason: "ended" | "role" | "seat" | "stopped" | "unreachable"): string {
    switch (reason) {
      case "ended": return t("This access has ended. The person at this computer can give a new one in Braavolabs.");
      case "role": return t("The person who gave this access may not start work in this workspace.");
      case "seat": return t("The person who gave this access has no seat in this workspace now.");
      case "stopped": return t("Work is stopped. Nothing is sent until a person resumes it.");
      case "unreachable": return t("Braavolabs could not check the rights of this access. The call was not sent. Try again.");
    }
  }
  private refusal(reason: Parameters<LocalAddress["words"]>[0]): Refused {
    return new Refused(reason === "unreachable" ? "unavailable" : reason === "ended" ? "unauthorized" : "forbidden", this.words(reason));
  }

  /** The access behind the request, good now. */
  private present(req: IncomingMessage): Access {
    const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7).trim() : "";
    const own = req.headers["x-api-key"];
    const presented = bearer.startsWith("braavo-local-") ? bearer : typeof own === "string" ? own : "";
    const access = presented ? this.d.access.byToken(presented) : undefined;
    if (!access) throw new Refused("unauthorized", t("This address needs the token that was given to this tool in Braavolabs."));
    if (!this.d.access.live(access)) throw this.refusal("ended");
    return access;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0];
    const wire: Wire = path === "/v1/messages" || req.headers["anthropic-version"] !== undefined ? anthropic : openai;
    try {
      // A browser names itself on every request to this address; no page may use it, whoever wrote the page. The exact
      // host keeps out a page whose own name was pointed at this computer.
      if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) throw new Refused("forbidden", "requests from web pages are not allowed");
      if (req.headers.host !== `127.0.0.1:${this.port}` && req.headers.host !== `localhost:${this.port}`) throw new Refused("forbidden", "unexpected host");
      const access = this.present(req);
      const route = `${req.method} ${path}`;
      if (route === "GET /v1/models") return this.json(res, 200, wire.models(access.models));
      if (route !== "POST /v1/chat/completions" && route !== "POST /v1/messages") throw new Refused("not-found", "this address offers /v1/chat/completions, /v1/messages and /v1/models");
      if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new Refused("invalid", "the content type must be application/json");
      const call = wire.parse(await this.body(req));
      await this.answer(access, call, wire, res);
    } catch (error) {
      const refused = error instanceof Refused ? error : error instanceof WireError ? new Refused("invalid", error.message) : new Refused("unavailable", "internal error");
      const { status, body } = wire.error(refused.kind, refused.message);
      this.json(res, status, body);
    }
  }

  private async body(req: IncomingMessage): Promise<unknown> {
    let size = 0; const chunks: Buffer[] = [];
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) throw new Refused("too-large", "the request is too large");
      chunks.push(chunk as Buffer);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new Refused("invalid", "the body is not JSON"); }
  }

  /** The full id, or the bare model name when only one given model has it (some tools accept no other form). */
  private chosen(access: Access, asked: string): string {
    if (access.models.includes(asked)) return asked;
    const same = access.models.filter(m => split(m).model === asked);
    if (same.length !== 1) throw new Refused("model", t("This access does not include that model. GET /v1/models lists what it includes."));
    return same[0];
  }

  private async answer(access: Access, call: WireCall, wire: Wire, res: ServerResponse): Promise<void> {
    const { store, runs } = this.d;
    const { provider, model } = split(this.chosen(access, call.model));
    if ([...this.running].filter(r => r.accessId === access.id).length >= CALLS_AT_ONCE) throw new Refused("busy", t("Too many calls of this tool run at the same time. Try again in a moment."));
    if (!store.getCompany(access.companyId)) throw this.refusal("ended");

    if (this.closing) throw this.refusal("stopped");
    const ask = { account: { apiUrl: access.apiUrl, owner: access.owner }, platformCompanyId: this.d.platformCompany?.(access.companyId), computerId: access.computerId };

    const run = runs.register("local-address"); // nothing between here and `try` may throw: `finally` gives the place back
    const ac = new AbortController();
    let cut: Refused | undefined; let stream: WireStream | undefined; let over = false;
    const finish = (error: Refused) => {
      if (over) return;
      over = true;
      if (stream && res.headersSent) { if (!res.destroyed) res.end(stream.error(error.kind, error.message)); return; }
      const { status, body } = wire.error(error.kind, error.message);
      this.json(res, status, body);
    };
    // The tool gets its answer at once; the money is settled when the provider's side has ended too.
    const running: Running = { accessId: access.id, cut: refused => { if (cut) return; cut = refused; ac.abort(); finish(refused); } };
    this.running.add(running);
    const stopped = () => running.cut(this.refusal("stopped"));
    if (run.signal.aborted) stopped(); else run.signal.addEventListener("abort", stopped, { once: true });
    const gone = () => { if (!res.writableFinished) { over = true; ac.abort(); } };
    res.on("close", gone);
    const check = async (first: boolean) => {
      if (!this.d.access.live(this.d.access.get(access.id))) return running.cut(this.refusal("ended"));
      const answer = await this.d.person.may(ask);
      if (answer.ok) return;
      if (answer.reason === "ended") {
        if (answer.why === "signed-out") this.sweep(); else this.end(answer.why); // who signed in since then keeps what they gave
        return running.cut(this.refusal("ended"));
      }
      // A server that does not answer for a moment ends no answer that was allowed to start.
      if (first || answer.reason !== "unreachable") running.cut(this.refusal(answer.reason));
    };
    let watch: NodeJS.Timeout | undefined;
    try {
      await check(true);
      if (cut || ac.signal.aborted) return;
      watch = setInterval(() => { void check(false).catch(() => undefined); }, this.d.watchMs ?? WATCH_MS);
      watch.unref();
      const result = await this.send(access, provider, model, call, AbortSignal.any([ac.signal, AbortSignal.timeout(this.d.timeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS)]), event => {
        if (over || !call.stream) return;
        if (event.type !== "text" && event.type !== "tool_call") return;
        if (!stream) {
          stream = wire.stream(randomUUID(), call.model, call);
          res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
          res.write(stream.start());
        }
        res.write(event.type === "text" ? stream.text(event.text) : stream.tool(event.call));
      });
      if (over) return;
      over = true;
      if (!call.stream) return this.json(res, 200, wire.answer(randomUUID(), call.model, result));
      if (!stream) {
        stream = wire.stream(randomUUID(), call.model, call);
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
        res.write(stream.start());
      }
      res.end(stream.end(result));
    } catch (error) {
      finish(cut ?? this.failure(error));
    } finally {
      clearInterval(watch);
      run.signal.removeEventListener("abort", stopped);
      res.off("close", gone);
      this.running.delete(running);
      run.end();
    }
  }

  private failure(error: unknown): Refused {
    if (error instanceof Refused) return error;
    if (error instanceof SpendHoldRefused) return new Refused("limit", error.message);
    if (error instanceof ProviderHttpError) {
      if (error.status === 429 || error.status === 529) return new Refused("provider-busy", t("The provider is busy or its limit is reached. Try again later."));
      if ([400, 404, 413, 422].includes(error.status)) return new Refused("invalid", t("The provider refused this request ({0}).", error.status));
    }
    return new Refused("provider", t("The provider did not give a complete answer."));
  }

  /** One paid or free call. Booked against the access before it leaves, on top of the company's and the platform's reservation. */
  private async send(access: Access, provider: string, model: string, call: WireCall, signal: AbortSignal, onEvent: (event: StreamEvent) => void): Promise<WireResult> {
    const { store } = this.d; const book = this.d.access;
    let outcome: CallOutcome | undefined;
    const settle = (id: string, result: CallOutcome) => {
      outcome = result;
      if (result.kind === "no-charge") book.settle(id, { state: "not-sent" });
      else if (result.kind === "unknown") book.settle(id, { state: "cut" });
      else book.settle(id, { state: "done", micros: micros(usdFor(provider, model, result.inputTokens, result.outputTokens, store.priceOverrides) ?? 0), inputTokens: result.inputTokens, outputTokens: result.outputTokens });
    };
    const company = held(store, { companyId: access.companyId }, { keys: this.d.keys, gate: this.d.gateFor(access.companyId) }).gate!;
    const reserve = async (size: CallSize, callId: string | undefined, stop: AbortSignal) => {
      const inputTokens = worstCaseTokens(size.inputBytes, size.messageCount);
      const price = this.price(provider, model, inputTokens);
      if (!price) throw new SpendHoldRefused(t("The price of {0} is not known, so no spending limit could hold for it. Add it to {1} first.", `${provider}/${model}`, "~/.braavo/prices.json"));
      const id = book.book(access.id, provider, model, micros((inputTokens / 1e6) * price.inputPerM + (size.maxOutputTokens / 1e6) * price.outputPerM));
      if (!id) throw new SpendHoldRefused(t("What is left of the spending limit of this tool does not cover this call. It was not sent."));
      let release;
      try { release = await company.reserve(size, callId, stop); }
      catch (error) { settle(id, { kind: "no-charge" }); throw error; }
      if (stop.aborted) { // ended while the platform was asked: it never leaves, so it costs nothing
        settle(id, { kind: "no-charge" }); await release?.({ kind: "no-charge" });
        throw new SpendHoldRefused(t("Stopped before the call was sent."));
      }
      return async (result: CallOutcome) => { try { settle(id, result); } finally { await release?.(result); } };
    };
    const isFree = free(provider, model);
    const deps: ProviderDeps = goalProvider({
      keys: this.d.keys, steady: true, usage: this.d.usageFor?.(access.companyId), gate: { ...(company.single ? { single: true as const } : {}), reserve }, singleRequest: true,
      maxTokens: call.maxTokens ?? DEFAULT_MAX_TOKENS, fields: providerFields(provider, call), requireFinish: typeof call.choice !== "object",
      ...(this.d.fetchImpl ? { fetchImpl: this.d.fetchImpl } : {}), ...(this.d.anthropicClient ? { anthropicClient: this.d.anthropicClient } : {}),
    });
    const prepared = prepareCall({ provider, model }, deps);
    if (!prepared.ok) throw new Refused("unavailable", prepared.message);

    // Nothing, unless the person set a price for the local model themselves: then its worst case is booked like any other.
    const own = isFree ? this.price(provider, model, 0) : null;
    const worstInput = worstCaseTokens(Buffer.byteLength(JSON.stringify([call.system, call.messages, call.tools])), call.messages.length + 1);
    const worstOutput = call.maxTokens ?? DEFAULT_MAX_TOKENS; let neverLeft = false;
    const most = own ? micros((worstInput / 1e6) * own.inputPerM + (worstOutput / 1e6) * own.outputPerM) : 0;
    const freeId = isFree ? book.book(access.id, provider, model, most) : undefined;
    if (isFree && !freeId) throw most ? new SpendHoldRefused(t("What is left of the spending limit of this tool does not cover this call. It was not sent.")) : this.refusal("ended");
    const calls: ChatToolCall[] = []; let words = ""; let usage = { inputTokens: 0, outputTokens: 0 }; let stop: WireResult["stop"] | undefined;
    try {
      for await (const event of prepared.stream({ ...(call.system ? { system: call.system } : {}), messages: call.messages, ...(call.tools ? { tools: call.tools } : {}) }, signal)) {
        if (event.type === "text") words += event.text;
        else if (event.type === "tool_call") calls.push(event.call);
        else if (event.type === "usage") usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
        else if (event.type === "done") stop = event.stopReason;
        onEvent(event);
      }
    } catch (error) { neverLeft = refusedUnbilled(error); throw error;
    } finally {
      // Local servers need not count. With a price of the person the worst case then stands, for the tool and for the company.
      if (most && stop && !usage.inputTokens) usage = { inputTokens: worstInput, outputTokens: worstOutput };
      if (freeId) settle(freeId, stop ? { kind: "usage", ...usage } : { kind: neverLeft ? "no-charge" : "unknown" });
      // Also after a cut call: its worst case counts against the budget too.
      setImmediate(() => { try { checkBudgets(store, access.companyId, undefined, this.now().toISOString(), this.d.notify); } catch { /* the store was closed meanwhile */ } });
    }
    // Right after the stream: a cost row of the real counts takes the place of the running call's worst case (call-holds.ts).
    // A cut call gets its worst case from `held`.
    if (outcome?.kind === "usage") store.recordCost({ companyId: access.companyId, provider, model, ...usage, ...(isFree ? { standIn: true as const } : {}) }); // a free call was never held: its row must not take the place of a paid one
    // Without a proof of its end a stream may be cut, although it looks finished: a cut answer is never given as a whole one.
    if (!stop || ((provider === "ANTHROPIC" || !deps.requireFinish) && outcome?.kind !== "usage")) throw new Error("incomplete");
    // A tool without parameters loses nothing when its empty arguments never came.
    const takesNothing = (name: string) => call.tools?.some(tool => tool.name === name && Object.entries(tool.inputSchema).every(([key, v]) =>
      ["type", "title", "description", "$schema"].includes(key) || (key === "additionalProperties" && v === false) || (["properties", "required"].includes(key) && !Object.keys(v ?? {}).length)));
    // A free call has no such proof when one tool was demanded. The arguments are then the proof: a cut JSON object is none.
    if (isFree && !deps.requireFinish && !(calls.length && calls.every(c => isObject(c.argumentsJson || (takesNothing(c.name) ? "{}" : ""))))) throw new Error("incomplete");
    return { text: words, calls, stop, ...usage };
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent || res.destroyed) { res.end(); return; }
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }
}
