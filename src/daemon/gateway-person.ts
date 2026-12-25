import { apiFetch, type FetchLike } from "../forge/client";
import type { Config } from "../forge/config";
import { readLatches } from "../forge/scope-stop";
import { accountOf, type Account } from "./usage-outbox";
import type { EndedWhy } from "./gateway-store";

/**
 * EK1-06: a tool has at most the rights of the person who gave it access, now, not on the day it was given. The server says
 * who that is, whether they have a seat and whether the workspace or the company is stopped.
 */
export type PersonAnswer =
  | { ok: true }
  | { ok: false; reason: "role" | "seat" | "stopped" | "unreachable" }
  /** For good: every access ends. */
  | { ok: false; reason: "ended"; why: EndedWhy };
export interface PersonAsk { account: Account; platformCompanyId?: string; computerId: string | null }

/** A yes is good for this long. A no, and no answer, are asked again every time. */
export const PERSON_FRESH_MS = 15_000;
const MAY_WORK = new Set(["MEMBER", "ADMIN", "OWNER"]);
type Answer = { status: number; body: any };
const ANSWER_MS = 8_000;

export class PersonCheck {
  private readonly fresh = new Map<string, number>();
  private readonly asking = new Map<string, Promise<PersonAnswer>>();
  constructor(private readonly load: () => Config, private readonly o: { fetchImpl?: FetchLike; now?: () => number } = {}) {}

  /** Read from the stored sign-in alone, so it can be asked often. */
  account(account: Account): PersonAnswer {
    let now: Account | null;
    try { now = accountOf(this.load()); } catch { return { ok: false, reason: "unreachable" }; }
    return now && now.apiUrl === account.apiUrl && now.owner === account.owner ? { ok: true } : { ok: false, reason: "ended", why: "signed-out" };
  }

  async may(ask: PersonAsk): Promise<PersonAnswer> {
    const here = this.account(ask.account);
    if (!here.ok) return here;
    const key = JSON.stringify(ask); const now = this.o.now ?? Date.now;
    if ((this.fresh.get(key) ?? 0) > now()) return { ok: true };
    const running = this.asking.get(key);
    if (running) return running;
    const until = now() + PERSON_FRESH_MS; // counted from the question, not from the answer
    const asked = this.ask(ask).catch((): PersonAnswer => ({ ok: false, reason: "unreachable" })).then(answer => {
      this.asking.delete(key);
      if (answer.ok) this.fresh.set(key, until); else this.fresh.delete(key);
      return answer;
    });
    this.asking.set(key, asked);
    return asked;
  }

  /** Whether the platform lists this computer for the person; undefined = no answer to go by, "off" = it keeps no such list. */
  async listsComputer(computerId: string): Promise<boolean | "off" | undefined> {
    const r = await this.get("/executor/v1/computers");
    if (r.status === 404) return "off";
    if (r.status !== 200 || !Array.isArray(r.body?.computers)) return undefined;
    if (r.body.computers.some((c: any) => c?.computerId === computerId)) return true;
    return r.body.truncated === true ? undefined : false;
  }

  private async get(path: string): Promise<Answer> {
    const first = this.load();
    const send = (cfg: Config) => apiFetch(path, { cfg, raw: true, signal: AbortSignal.timeout(ANSWER_MS), ...(this.o.fetchImpl ? { fetchImpl: this.o.fetchImpl } : {}) }) as Promise<Answer>;
    const answer = await send(first);
    // Another process may have renewed the sign-in at the same moment.
    const again = answer.status === 401 ? this.load() : undefined;
    return again?.token && again.token !== first.token ? send(again) : answer;
  }

  private async ask({ platformCompanyId, computerId, account }: PersonAsk): Promise<PersonAnswer> {
    const unreachable: PersonAnswer = { ok: false, reason: "unreachable" };
    const me = await this.get("/users/me");
    if (me.status !== 200 || typeof me.body?.role !== "string") return unreachable;
    // One after the other: a renewal of the sign-in works only once.
    if (!MAY_WORK.has(me.body.role)) return { ok: false, reason: "role" };
    // 404: this server does not have the feature on.
    const stops = await this.get("/governance/scope-stop");
    if (stops.status !== 404) {
      if (stops.status !== 200) return unreachable;
      const latches = readLatches(stops.body); // an entry nobody can read throws: not known is not "running"
      if (latches.some(l => l.scope === "tenant" || (l.scope === "company" && l.targetId === platformCompanyId))) return { ok: false, reason: "stopped" };
    }
    const seats = await this.get("/billing/seats");
    if (seats.status !== 404) {
      if (seats.status !== 200 || typeof seats.body?.canStart !== "boolean") return unreachable;
      if (!seats.body.canStart) return { ok: false, reason: "seat" };
    }
    if (computerId) {
      const listed = await this.listsComputer(computerId);
      if (listed === undefined || listed === "off") return unreachable;
      if (!listed) return { ok: false, reason: "ended", why: "computer-removed" };
    }
    return this.account(account); // a change of account while the server was asked
  }
}
