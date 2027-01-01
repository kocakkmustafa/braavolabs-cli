import { t } from "./locale";
import { callerIdentityEnabled, callerProof, callerRefusal, callerSessionRenewed } from "./caller-proof";
/**
 * braavo API client — the same dep-free fetch + single-401-refresh pattern the
 * braavo bin uses, but factored so tests can inject `fetchImpl` and `save`
 * (no disk, no network). Non-2xx throws `ApiError` (caller prints via ui.fail
 * + exit) instead of exiting inside the helper — keeps it unit-testable.
 *
 * Endpoint contracts are load-bearing here (see server routers):
 *   POST /research/compare   → { id, status:"PENDING" }  (async; poll GET /research/:id)
 *   GET  /research/:id        → full session row (PENDING→RUNNING→COMPLETED|FAILED)
 *   POST /research/cascade    → synchronous result (NO companyId in body)
 *   GET  /billing/savings     → savings report (tenant-scoped, no companyId)
 */
import { requestScope, withRequestScope, waitWithAbort, positiveTimeout, DEFAULT_REQUEST_TIMEOUT_MS, DEFAULT_INFERENCE_TIMEOUT_MS } from "./request-scope";
import { payOnce, type PaidAnswer } from "./paid-once";
import { neverArrived, noteFate, refuses, type DeliveryState } from "./request-words";
import { passSecondStep, secondStepHandle, type AskCode } from "./second-step";
import { Config, adoptRenewedPair, hasConfigOwner, isConfigOwnerCurrent, saveConfigIfCurrent, assertHostSafeForCredentials, UntrustedHostError } from "./config";

export class ApiError extends Error {
  status: number;
  /** The server's name for this refusal, when it gives one. */
  readonly code?: string;
  /** The server's code and values for the reason of this refusal, as they came (refusal.ts). */
  reason?: unknown;
  /** The message is the server's own text, not a sentence of this program. */
  fromServer?: true;
  /** The answer of an earlier model that was already paid for when a Stop ended the cascade, as it came. */
  stoppedAnswer?: unknown;
  constructor(status: number, message: string, code?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    if (typeof code === "string") this.code = code;
  }
}

/** Answers whose text was already replaced by a sentence of this program. */
const ownWords = new WeakSet<object>();
/** The error of a refused answer: the server's text, its code and its reason. */
export function serverError(status: number, body: unknown, statusText = ""): ApiError {
  const b = (body && typeof body === "object" ? body : {}) as { error?: any; message?: any; code?: unknown; errorReason?: unknown; stoppedAnswer?: unknown };
  const said = b.error ?? b.message;
  const error = new ApiError(status, said ?? statusText, b.code);
  if (b.errorReason !== undefined) error.reason = b.errorReason;
  if (b.stoppedAnswer) error.stoppedAnswer = b.stoppedAnswer;
  if (said && !ownWords.has(b)) error.fromServer = true;
  return error;
}

/** GUV-02: the server refuses this sign-in for good. The message is one sentence for the person. */
export class SessionEndedError extends ApiError {
  constructor() {
    super(401, t("You are signed out: this sign-in has ended or was ended on another device. Sign in again: braavo login"));
  }
}

/** Authentication response/persistence failures are terminal for a relay. */
export class AuthenticationProtocolError extends ApiError {}
export class AuthenticationPersistenceError extends Error {
  constructor(cause: unknown) {
    super(t("Could not persist refreshed authentication"), { cause });
    this.name = "AuthenticationPersistenceError";
  }
}

// Keep this distinct from malformed refresh data, persistence and host errors.
// Raw callers handle HTTP failures as results; normal callers need the status
// so a relay can retry a temporary authentication-service outage.
class TransientRefreshError extends ApiError {}

export type FetchLike = (url: string, init?: any) => Promise<any>;

export interface RequestOpts {
  /** One wall-clock budget for headers, refresh waiting, replay and JSON body. */
  timeoutMs?: number;
  method?: string;
  /** It costs money: the same command is paid once, also when its answer is lost (paid-once.ts). */
  paid?: boolean;
  body?: unknown;
  auth?: boolean;
  raw?: boolean;
  /** Return a successful response's stream without consuming it as JSON. */
  stream?: boolean;
  /** Cancel the request, including a replay after authentication refresh. */
  signal?: AbortSignal;
  /** Renew the sign-in first when its access token ends sooner than this. For work that then runs on that one token. */
  validForMs?: number;
  cfg: Config;
  /** Persist cfg after a refresh; defaults to the conditional on-disk save. */
  save?: (c: Config) => void | Promise<void>;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
}

export interface RawResult {
  status: number;
  statusText: string;
  body: any;
}

/** A logout/login transition must invalidate even an identical restored pair. */
export class SessionChangedError extends Error {
  constructor() {
    super(t("Session changed while the request was pending"));
    this.name = "SessionChangedError";
  }
}
export interface SessionSnapshot {
  revision: number;
  apiUrl: string;
  token?: string;
  refreshToken?: string;
}
const sessions = new WeakMap<Config, SessionSnapshot>();
const refreshes = new WeakMap<Config, { owner: SessionSnapshot; promise: Promise<string | undefined> }>();

/** The refresh token the server refused, per config: a running program does not send it a second time. */
const refused = new WeakMap<Config, string>();
/** A closed account stays closed: its answer is repeated here instead of asking the server at every request. */
/** The server's own sentence about a closed account. */
const closedAccount = (status: number, message: string) => Object.assign(new TransientRefreshError(status, message), { fromServer: true as const });
const closedAccounts = new WeakMap<Config, { refreshToken: string; status: number; message: string }>();
let sessionEnded: ((cfg: Config) => void) | undefined;
/** For a program that keeps running: told once when the server refuses to renew the sign-in. */
export function onSessionEnded(listener: ((cfg: Config) => void) | undefined): void { sessionEnded = listener; }

function currentSession(cfg: Config): SessionSnapshot {
  let state = sessions.get(cfg);
  if (!state) {
    state = { revision: 0, apiUrl: cfg.apiUrl, token: cfg.token, refreshToken: cfg.refreshToken };
    sessions.set(cfg, state);
  } else if (state.apiUrl !== cfg.apiUrl || state.token !== cfg.token || state.refreshToken !== cfg.refreshToken) {
    state.revision++;
    state.apiUrl = cfg.apiUrl; state.token = cfg.token; state.refreshToken = cfg.refreshToken;
  }
  return state;
}
export function captureSession(cfg: Config): SessionSnapshot {
  return { ...currentSession(cfg) };
}
export function isCurrentSession(cfg: Config, owner: SessionSnapshot): boolean {
  const state = currentSession(cfg);
  return state.revision === owner.revision && state.apiUrl === owner.apiUrl;
}
export function invalidateSession(cfg: Config): void {
  currentSession(cfg).revision++;
}
function assertSession(cfg: Config, owner: SessionSnapshot): void {
  if (!isCurrentSession(cfg, owner)) throw new SessionChangedError();
}

/** The pair another program saved for this same sign-in, if there is one. A config file that is busy counts as none yet. */
function takeRenewedPair(cfg: Config, state: SessionSnapshot, apiUrl: string): string | undefined {
  const before = cfg.token;
  try { if (!adoptRenewedPair(cfg)) return undefined; }
  catch { return undefined; }
  state.token = cfg.token; state.refreshToken = cfg.refreshToken;
  if (cfg.token) callerSessionRenewed(apiUrl, before, cfg.token);
  return cfg.token;
}

/** True only when the token itself says that it ends within `ms`. */
function endsWithin(token: string | undefined, ms: number): boolean {
  try {
    const { exp } = JSON.parse(Buffer.from(token!.split(".")[1], "base64url").toString("utf8"));
    return typeof exp === "number" && exp * 1_000 - Date.now() < ms;
  } catch { return false; }
}

/** One refresh per captured owner/pair. Rotation itself keeps that owner alive. */
async function refreshSession(
  cfg: Config,
  owner: SessionSnapshot,
  doFetch: FetchLike,
  save: (c: Config) => void | Promise<void>,
): Promise<string | undefined> {
  assertSession(cfg, owner);
  const pending = refreshes.get(cfg);
  if (pending && pending.owner.revision === owner.revision && pending.owner.apiUrl === owner.apiUrl) {
    // Rotation updates memory before async persistence finishes. Join that
    // flight before reusing its pair so a late 401 cannot bypass a failed save.
    const token = await pending.promise;
    assertSession(cfg, owner);
    return token === undefined ? undefined : cfg.token;
  }
  const current = currentSession(cfg);
  if (current.token !== owner.token || current.refreshToken !== owner.refreshToken) {
    return current.token; // A late 401 can reuse the already rotated pair.
  }
  if (!owner.refreshToken) return undefined;
  const closed = closedAccounts.get(cfg);
  if (closed && closed.refreshToken === owner.refreshToken) throw closedAccount(closed.status, closed.message);
  // A refused token is not sent again, but another program may have saved a newer pair in the meantime.
  if (refused.get(cfg) === owner.refreshToken) return takeRenewedPair(cfg, current, owner.apiUrl);
  let flight = refreshes.get(cfg);
  if (!flight || flight.owner.revision !== owner.revision || flight.owner.apiUrl !== owner.apiUrl ||
      flight.owner.token !== owner.token || flight.owner.refreshToken !== owner.refreshToken) {
    const promise = withRequestScope({ timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }, async scope => {
      const r = await scope.wait(doFetch(`${owner.apiUrl.replace(/\/+$/, "")}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: owner.refreshToken }),
        signal: scope.signal,
      }));
      assertNotAborted(scope.signal);
      assertSession(cfg, owner);
      if (!r.ok) {
        if (r.status === 408 || r.status === 429 || (r.status >= 500 && r.status < 600)) {
          throw new TransientRefreshError(r.status, t("Authentication refresh temporarily unavailable"));
        }
        // Something between here and the server may refuse too: only these two are the server's word about the sign-in.
        if (r.status !== 400 && r.status !== 401) {
          const body = await scope.wait(r.json()).catch(() => undefined) as { code?: unknown; error?: unknown } | undefined;
          if (body?.code === "ACCOUNT_CLOSED" && typeof body.error === "string") {
            closedAccounts.set(cfg, { refreshToken: owner.refreshToken!, status: r.status, message: body.error });
            throw closedAccount(r.status, body.error);
          }
          return undefined;
        }
        // Another program on this computer may be renewing the same sign-in right now; its new pair is on disk in a moment.
        for (let tries = 0; tries < 8 && hasConfigOwner(cfg) && isConfigOwnerCurrent(cfg); tries++) {
          await scope.wait(new Promise(resolve => setTimeout(resolve, 250)));
        }
        assertSession(cfg, owner);
        const renewed = takeRenewedPair(cfg, current, owner.apiUrl);
        if (renewed) return renewed;
        refused.set(cfg, owner.refreshToken!);
        if (isConfigOwnerCurrent(cfg)) sessionEnded?.(cfg);
        return undefined;
      }
      let d: { token?: string; refreshToken?: string };
      try { d = await scope.wait(r.json()); }
      catch (error) {
        if (error instanceof SyntaxError) throw new AuthenticationProtocolError(503, t("Invalid authentication response"));
        throw error; // A dropped refresh response body is still a transport failure.
      }
      assertSession(cfg, owner);
      assertNotAborted(scope.signal);
      if (typeof d?.token !== "string" || !d.token.trim() ||
          (d.refreshToken !== undefined && (typeof d.refreshToken !== "string" || !d.refreshToken.trim()))) {
        throw new AuthenticationProtocolError(503, t("Invalid authentication response"));
      }
      callerSessionRenewed(owner.apiUrl, cfg.token, d.token);
      cfg.token = d.token;
      if (d.refreshToken !== undefined) cfg.refreshToken = d.refreshToken;
      // These writes are our own rotation, not a new account/session.
      current.token = cfg.token; current.refreshToken = cfg.refreshToken;
      try { await save(cfg); }
      catch (error) { throw new AuthenticationPersistenceError(error); }
      finally { assertSession(cfg, owner); assertNotAborted(scope.signal); }
      return cfg.token;
    });
    flight = { owner, promise };
    refreshes.set(cfg, flight);
    const cleanup = () => { if (refreshes.get(cfg) === flight) refreshes.delete(cfg); };
    void promise.then(cleanup, cleanup);
  }
  const token = await flight.promise;
  assertSession(cfg, owner);
  return token === undefined ? undefined : cfg.token;
}


/**
 * JSON request against the configured API base. Mirrors braavo's behavior:
 * Bearer auth by default, exactly one transparent refresh on 401, `raw` mode
 * hands back {status,body} so callers can branch on codes.
 */
export async function apiFetch(path: string, opts: RequestOpts): Promise<any> {
  if (!opts.paid) return fetchOnce(path, opts, { state: "not_sent" });
  // The yes to a cost limit is not what is asked for: the same start run again brings a newer one.
  const { costConsent: _yes, ...asked } = (opts.body ?? {}) as Record<string, unknown>;
  return payOnce([opts.cfg.apiUrl, path, asked], async (id, answer) => {
    const delivery: Delivery = { state: "not_sent", answer };
    try { return await fetchOnce(`${path}?once=${id}`, opts, delivery); }
    finally { if (delivery.state === "not_sent") answer.neverSent = true; }
  }, opts.signal);
}
interface Delivery { state: DeliveryState; answer?: PaidAnswer }

async function fetchOnce(path: string, opts: RequestOpts, delivery: Delivery): Promise<any> {
  const scope = requestScope(opts);
  try {
    assertNotAborted(scope.signal);
    const result = await scope.wait(apiFetchWithinScope(path, { ...opts, signal: scope.signal }, delivery));
    if (opts.stream && !opts.raw && result?.body) return scope.streamResponse(result);
    scope.dispose();
    return result;
  } catch (error) {
    scope.dispose();
    noteFate(error, { state: delivery.state, host: hostOf(opts.cfg.apiUrl), reads: (opts.method ?? "GET") === "GET" });
    throw error;
  }
}
const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return ""; } };

async function apiFetchWithinScope(path: string, opts: RequestOpts, delivery: Delivery): Promise<any> {
  const { cfg } = opts;
  const owner = captureSession(cfg);
  // BR-P0-004 — custom-host credential safety. Every credential the CLI holds
  // crosses this function: the password in the /auth/login body, the Bearer
  // access token on authed calls, and the refresh token on the 401 retry. Gate
  // the destination BEFORE any of them is put on the wire. cfg.apiUrl is
  // attacker-influenceable via `--api`, BRAAVO_API_URL and ~/.braavo/config.json.
  assertHostSafeForCredentials(owner.apiUrl, { allowCustomHost: cfg.allowCustomHost });
  const authed = opts.auth !== false;
  const save = opts.save ?? ((next: Config) => {
    let persisted = false;
    try {
      persisted = saveConfigIfCurrent(next, owner);
    } finally {
      if (!persisted) {
        invalidateSession(next);
        next.token = undefined; next.refreshToken = undefined;
      }
    }
    if (!persisted) throw new SessionChangedError();
  });
  const doFetch: FetchLike = opts.fetchImpl ?? (globalThis.fetch as FetchLike);
  const expectedOrigin = new URL(owner.apiUrl).origin;

  const checkedFetch: FetchLike = async (url, init = {}) => {
    // Native fetch follows 301/302/307/308 by default and can replay a POST
    // body and Authorization header to the redirect target. That would bypass
    // the host gate above after it had already approved only the initial URL.
    const res = await waitWithAbort(doFetch(url, { ...init, redirect: "manual" }), init.signal);
    const status = Number(res?.status);
    if ((status >= 300 && status < 400) || res?.redirected === true) {
      throw new UntrustedHostError(
        t("Refusing credential-bearing redirect from {0}; no redirected request was sent.", expectedOrigin),
      );
    }
    if (typeof res?.url === "string" && res.url !== "") {
      let responseOrigin: string;
      try {
        responseOrigin = new URL(res.url).origin;
      } catch {
        throw new UntrustedHostError(t("Refusing a response with an invalid final URL."));
      }
      if (responseOrigin !== expectedOrigin) {
        throw new UntrustedHostError(
          t("Refusing a response that escaped the approved API origin {0}.", expectedOrigin),
        );
      }
    }
    return res;
  };

  const req = async (tok?: string) => {
    assertSession(cfg, owner);
    assertNotAborted(opts.signal);
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error(t("Request aborted"));
    const url = `${owner.apiUrl.replace(/\/+$/, "")}${path}`;
    const method = opts.method ?? "GET";
    const text = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    let proof: string | undefined;
    if (tok && callerIdentityEnabled()) {
      // A new proof for every attempt: the server accepts each request id once.
      proof = await waitWithAbort(callerProof({ cfg, apiUrl: owner.apiUrl, url, method, text, save: opts.save,
        current: () => isCurrentSession(cfg, owner) }), opts.signal);
      assertSession(cfg, owner);
      assertNotAborted(opts.signal);
    }
    delivery.state = "unknown";
    const answer = await checkedFetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(opts.stream ? { Accept: "text/event-stream" } : {}),
        ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
        ...(proof ? { "x-braavo-caller": proof } : {}),
      },
      ...(opts.body !== undefined ? { body: text } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }).catch(error => { if (neverArrived(error)) delivery.state = "not_sent"; throw error; });
    if (refuses(Number(answer?.status))) delivery.state = "refused";
    return answer;
  };

  // What the server said to a paid request. A page of a proxy in front of it carries no words of the server.
  const heard = (r: any, body: any): void => {
    if (delivery.answer) Object.assign(delivery.answer, { status: Number(r.status), code: body?.code, said: !!(body?.code || body?.error || body?.message),
      replayed: (r.headers?.get?.("Idempotency-Replayed") ?? null) !== null });
  };
  let ended = false;
  let early: string | undefined;
  if (opts.validForMs && authed && owner.refreshToken && endsWithin(owner.token, opts.validForMs)) {
    try { early = await waitWithAbort(refreshSession(cfg, owner, checkedFetch, save), opts.signal); }
    catch (error) { if (!(error instanceof TransientRefreshError)) throw error; } // the old token is still good for a while
  }
  let res = await req(authed ? early ?? owner.token : undefined);
  assertSession(cfg, owner);
    assertNotAborted(opts.signal);

  // Transparent single refresh on 401 (never on /auth/* to avoid loops).
  if (res.status === 401 && authed && owner.refreshToken && !path.startsWith("/auth/")) {
    let token: string | undefined;
    try {
      token = await waitWithAbort(refreshSession(cfg, owner, checkedFetch, save), opts.signal);
    } catch (error) {
      assertSession(cfg, owner);
    assertNotAborted(opts.signal);
      if (opts.raw && error instanceof TransientRefreshError) {
        const body = { error: error.message };
        if (!error.fromServer) ownWords.add(body);
        return { status: error.status, statusText: error.message, body } satisfies RawResult;
      }
      throw error;
    }
    if (token) res = await req(token);
    else ended = refused.get(cfg) === owner.refreshToken && isConfigOwnerCurrent(cfg);
    assertSession(cfg, owner);
    assertNotAborted(opts.signal);
  }

  if (opts.raw) {
    const body = res.status === 204 ? null : await waitWithAbort(res.json(), opts.signal).catch(error => { assertNotAborted(opts.signal); if (error instanceof SyntaxError) return {}; throw error; });
    assertSession(cfg, owner);
    assertNotAborted(opts.signal);
    heard(res, body);
    const refusal = callerRefusal(res.status, body) ?? (ended ? new SessionEndedError().message : undefined);
    if (!refusal) return { status: res.status, statusText: res.statusText, body } satisfies RawResult;
    const said = { ...(body as object), error: refusal, message: refusal };
    ownWords.add(said);
    return { status: res.status, statusText: res.statusText, body: said } satisfies RawResult;
  }

  if (!res.ok) {
    const b = (await waitWithAbort(res.json(), opts.signal).catch(error => { assertNotAborted(opts.signal); if (error instanceof SyntaxError) return {}; throw error; })) as { error?: string; message?: string; code?: unknown };
    assertSession(cfg, owner);
    assertNotAborted(opts.signal);
    heard(res, b);
    if (ended && !callerRefusal(res.status, b)) throw new SessionEndedError();
    const refusal = callerRefusal(res.status, b);
    throw refusal ? new ApiError(res.status, refusal, b.code) : serverError(res.status, b, res.statusText);
  }
  if (opts.stream) return res;
  if (res.status === 204) return null;
  const body = await waitWithAbort(res.json(), opts.signal);
  assertSession(cfg, owner);
    assertNotAborted(opts.signal);
  heard(res, body);
  return body;
}

// ── typed command wrappers ──────────────────────────────────────────────────

/** Matches the server's auth response verbatim (auth.service.ts): login /
 * register / refresh all return this exact shape, refreshToken always present.
 * Aligned with the Desktop client + server truth (audit C3 drift fix). */
export interface LoginResult {
  token: string;
  refreshToken: string;
  user: { id: string; email: string; name: string | null; role: string };
  tenant: { id: string; name: string; slug: string; plan: string };
}

export async function login(
  cfg: Config,
  creds: { email: string; password: string },
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void; askCode?: AskCode } = {},
): Promise<LoginResult> {
  const post = (path: string, body: unknown): Promise<RawResult> => apiFetch(path, {
    method: "POST", body, cfg, auth: false, raw: true, fetchImpl: o.fetchImpl, save: o.save,
  });
  let answer: { status: number; body: any; statusText?: string } = await post("/auth/login", creds);
  const handle = secondStepHandle(answer);
  if (handle) answer = await passSecondStep(handle, body => post("/auth/second-step", body), o.askCode, noAnswer);
  if (answer.status >= 200 && answer.status < 300) return answer.body;
  throw serverError(answer.status, answer.body, answer.statusText);
}

/** The request may not have arrived. A changed session and a refused address are something else. */
const noAnswer = (error: unknown): boolean =>
  !(error instanceof SessionChangedError || error instanceof UntrustedHostError);

export interface CompareParams {
  selections?: { provider: string; model: string; reasoningEffort?: "low" | "medium" | "high" }[];
  companyId: string;
  query: string;
  maxCandidates?: number;
  maxTokensPerCandidate?: number;
  maxCostUsd?: number;
}

/** POST /research/compare — returns the async session stub { id, status }. */
export async function startCompare(
  cfg: Config,
  p: CompareParams,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void; signal?: AbortSignal } = {},
): Promise<{ id: string; status: string }> {
  const body: Record<string, unknown> = { companyId: p.companyId, query: p.query };
  if (p.maxCandidates !== undefined) body.maxCandidates = p.maxCandidates;
  if (p.maxTokensPerCandidate !== undefined) body.maxTokensPerCandidate = p.maxTokensPerCandidate;
  if (p.maxCostUsd !== undefined) body.maxCostUsd = p.maxCostUsd;
  if (p.selections !== undefined) body.selections = p.selections;
  const result = await abortable(apiFetch(p.selections === undefined ? "/research/compare" : "/research/compare/selected", {
    method: "POST", body, cfg, fetchImpl: o.fetchImpl, save: o.save, signal: o.signal, paid: true,
  }), o.signal);
  if (typeof result?.id !== "string" || !result.id.trim()) {
    throw new ApiError(502, t("Invalid compare response; inspect research sessions before retrying."));
  }
  return result;
}

const COMPARE_TERMINAL_STATES = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const RUN_TERMINAL_STATES = new Set(["COMPLETED", "FAILED", "STOPPED", "CANCELLED"]);

export interface PollOptions {
  fetchImpl?: FetchLike;
  save?: (c: Config) => void;
  signal?: AbortSignal;
  intervalMs?: number;
  maxAttempts?: number;
  /** Total polling budget, including requests, refresh, parsing and delays. */
  timeoutMs?: number;
  requestTimeoutMs?: number;
  onTick?: (status: string, attempt: number) => void;
  /** The whole answer of the same look, after `onTick`. */
  onResult?: (result: unknown) => void;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error(t("Request aborted"));
}

/** A caller can leave a shared token refresh without cancelling other requests. */
function abortable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason ?? new Error(t("Request aborted"))); };
    const cleanup = () => signal.removeEventListener("abort", abort);
    pending.then(value => { cleanup(); signal.aborted ? abort() : resolve(value); },
      error => { cleanup(); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

function pollDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
    const abort = () => { cleanup(); reject(signal?.reason ?? new Error(t("Request aborted"))); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

/** GET /research/:id — the poll endpoint for both /research and /research/compare. */
export async function getSession(
  cfg: Config,
  id: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void; signal?: AbortSignal } = {},
): Promise<any> {
  return abortable(apiFetch(`/research/${encodeURIComponent(id)}`, { cfg, ...o }), o.signal);
}

async function pollResource(
  cfg: Config, path: string, terminal: Set<string>, label: string, o: PollOptions,
): Promise<any> {
  const owner = captureSession(cfg);
  const assertOwner = () => {
    assertSession(cfg, owner);
    if (!isConfigOwnerCurrent(cfg)) throw new SessionChangedError();
  };
  const maxAttempts = o.maxAttempts ?? 150;
  if (maxAttempts !== Infinity && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1)) throw new RangeError(t("maxAttempts must be a positive integer"));
  const intervalMs = o.intervalMs ?? 2000;
  if (!Number.isFinite(intervalMs) || intervalMs < 0) throw new RangeError(t("intervalMs must be a finite non-negative number"));
  const deadline = Date.now() + positiveTimeout(o.timeoutMs, 300_000);
  const requestMs = positiveTimeout(o.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    assertNotAborted(o.signal);
    assertOwner();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const result = await abortable(apiFetch(path, {
      cfg, fetchImpl: o.fetchImpl, save: o.save, signal: o.signal, timeoutMs: Math.min(requestMs, remainingMs),
    }), o.signal);
    assertNotAborted(o.signal);
    assertOwner();
    if (typeof result?.status !== "string" || !result.status.trim()) {
      throw new ApiError(502, t("Invalid status while polling {0}", label));
    }
    o.onTick?.(result.status, attempt);
    o.onResult?.(result);
    assertNotAborted(o.signal);
    assertOwner();
    if (terminal.has(result.status)) return result;
    if (attempt < maxAttempts) await pollDelay(Math.min(intervalMs, Math.max(1, deadline - Date.now())), o.signal);
  }
  throw new ApiError(408, t("Timed out polling {0}", label));
}

/** Stop waiting by aborting signal; this does not cancel remote inference. */
export async function pollCompare(cfg: Config, id: string, o: PollOptions = {}): Promise<any> {
  return pollResource(cfg, `/research/${encodeURIComponent(id)}`, COMPARE_TERMINAL_STATES,
    `research session ${id}`, o);
}

/** Watch until terminal or a 30-minute local waiting budget; remote work is unchanged. */
export async function pollRun(cfg: Config, id: string, o: PollOptions = {}): Promise<any> {
  return pollResource(cfg, `/runs/${encodeURIComponent(id)}`, RUN_TERMINAL_STATES, `run ${id}`,
    { intervalMs: 3000, maxAttempts: Infinity, timeoutMs: 1_800_000, ...o });
}

export interface CancelCompareResult {
  success: true;
  status: "COMPLETED" | "FAILED" | "CANCELLED";
}

/** Explicit server soft-cancel; terminal COMPLETED/FAILED results are preserved. */
export async function cancelCompare(
  cfg: Config, id: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void; signal?: AbortSignal } = {},
): Promise<CancelCompareResult> {
  const result = await abortable(apiFetch(`/research/${encodeURIComponent(id)}/cancel`, {
    cfg, method: "POST", body: {}, ...o,
  }), o.signal);
  if (result?.success !== true || !COMPARE_TERMINAL_STATES.has(result?.status)) {
    throw new ApiError(502, t("Invalid cancellation response; inspect the research session before retrying."));
  }
  return result;
}

export interface CascadeParams {
  prompt: string;
  confidenceThreshold?: number;
  secondOpinion?: boolean;
  budgetUsdCap?: number;
}

/**
 * POST /research/cascade — SYNCHRONOUS. Deliberately sends NO companyId: the
 * endpoint is a direct tenant-scoped prompt cascade (tenant derived from JWT).
 */
export async function cascade(
  cfg: Config,
  p: CascadeParams,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<any> {
  const body: Record<string, unknown> = { prompt: p.prompt };
  if (p.confidenceThreshold !== undefined) body.confidenceThreshold = p.confidenceThreshold;
  if (p.secondOpinion !== undefined) body.secondOpinion = p.secondOpinion;
  if (p.budgetUsdCap !== undefined) body.budgetUsdCap = p.budgetUsdCap;
  return apiFetch("/research/cascade", { method: "POST", body, cfg, ...o, paid: true, timeoutMs: o.timeoutMs ?? DEFAULT_INFERENCE_TIMEOUT_MS });
}

/** POST /auth/logout — best-effort server-side refresh-token revocation. Sends
 * the refresh token in the body so the server can revoke even when the ACCESS
 * token has expired: the endpoint is auth-optional and falls back to the refresh
 * token when the bearer is dead (audit #1 — without the body an expired bearer
 * 401s and the refresh token survives sign-out). Raw so a failure (offline /
 * already-expired) is swallowed by the caller; local creds are cleared
 * regardless. Server replies 200 { message }. */
export async function logout(
  cfg: Config,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<RawResult> {
  return apiFetch("/auth/logout", { method: "POST", body: { refreshToken: cfg.refreshToken }, cfg, raw: true, fetchImpl: o.fetchImpl, save: o.save });
}

/** GET /billing/savings?days=N — tenant-scoped, no companyId. */
export async function savings(
  cfg: Config,
  p: { days?: number } = {},
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  const q = p.days !== undefined ? `?days=${encodeURIComponent(String(p.days))}` : "";
  return apiFetch(`/billing/savings${q}`, { cfg, fetchImpl: o.fetchImpl, save: o.save });
}

// ── Media orchestration (FAZ E backend: image via fal.ai FLUX, TTS via
// Google/ElevenLabs). Contract: the server RE-computes the estimate and
// rejects generate unless acknowledgedCostUsd ≥ it (honesty mandate), so the
// CLI must always preview → show cost → send that exact estimate as the ack. ──

/** POST /media/preview → { estimate:{usd,units,note,...}, keyConfigured, acknowledgementRequired }. No spend. */
export async function mediaPreview(
  cfg: Config,
  body: Record<string, unknown>,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  return apiFetch("/media/preview", { method: "POST", body, cfg, fetchImpl: o.fetchImpl, save: o.save });
}

/** POST /media/generate (raw so the caller can branch on 400 COST_ACK_REQUIRED / 402 no-key). */
export async function mediaGenerate(
  cfg: Config,
  body: Record<string, unknown>,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<RawResult> {
  return apiFetch("/media/generate", { method: "POST", body, cfg, raw: true, paid: true, fetchImpl: o.fetchImpl, save: o.save });
}

/** GET /media/catalog → provider key-status (masked) + model/price catalogue. */
export async function mediaCatalog(
  cfg: Config,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  return apiFetch("/media/catalog", { cfg, fetchImpl: o.fetchImpl, save: o.save });
}

/** PUT /media/keys/:provider — store a tenant-scoped media BYOK key (server encrypts). */
export async function mediaKeyPut(
  cfg: Config,
  provider: string,
  apiKey: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<any> {
  return apiFetch(`/media/keys/${encodeURIComponent(provider)}`, { method: "PUT", body: { apiKey }, cfg, fetchImpl: o.fetchImpl, save: o.save });
}

/** DELETE /media/keys/:provider. */
export async function mediaKeyDelete(
  cfg: Config,
  provider: string,
  o: { fetchImpl?: FetchLike; save?: (c: Config) => void } = {},
): Promise<RawResult> {
  return apiFetch(`/media/keys/${encodeURIComponent(provider)}`, { method: "DELETE", cfg, raw: true, fetchImpl: o.fetchImpl, save: o.save });
}
