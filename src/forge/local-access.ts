import type { AccessView, CallView } from "../daemon/gateway";
import { daemonPaths, ensureToken, runningDaemon } from "../daemon/lifecycle";
import { DaemonClient, DaemonRequestError } from "./daemon-client";
import { EXIT } from "./exit-codes";
import { LOCAL_ACCESS_SYNTAX } from "./local-access-syntax";
import { dateText, moneyText, numberText, t } from "./locale";
import { sanitize } from "./tui/theme";

/**
 * EK1-06: `braavo local-access`: give another tool on this computer access to models, see it, take it back.
 * The daemon decides and asks the person through the system; this command only passes on what was typed.
 */
export interface LocalAccessOptions {
  args: string[]; flags: Record<string, string | boolean>;
  client?: Pick<DaemonClient, "json">; print?: (line: string) => void; fail?: (line: string) => void;
  /** Somebody can read the token: both ends are a terminal. */
  terminal?: boolean;
}
type Given = { access: AccessView; token: string; address: string | null };

const FLAGS: Record<string, string[]> = { give: ["models", "limit", "days", "company"], list: ["json"], calls: ["json"], "take-back": ["json"] };
const SHARED = ["api", "allow-custom-host"];

/** What a tool can and cannot do, in plain words; said where it is given. */
export function meaning(a: AccessView): string[] {
  return [
    t("It can send text to these models and get their answers: {0}", a.models.map(sanitize).join(", ")),
    t("It can cost at most {0} in total and works until {1}.", moneyText(a.limitUsd), dateText(a.expiresAt)),
    t("It cannot see your keys, and cannot reach your files, approvals, connections, employees or account through Braavolabs."),
    t("What it sends goes to the provider of the model, like your own calls."),
  ];
}
const stateText = (a: AccessView) => a.state === "live" ? t("works until {0}", dateText(a.expiresAt)) : a.state === "expired" ? t("expired")
  : a.endedWhy === "signed-out" ? t("ended by signing out") : a.endedWhy === "computer-removed" ? t("ended with this computer") : t("taken back");
const callState = (c: CallView) => c.state === "done" ? t("answered") : c.state === "not-sent" ? t("not sent") : c.state === "cut" ? t("cut; counted at its highest cost") : t("running");

export async function localAccessCommand(o: LocalAccessOptions): Promise<number> {
  const print = o.print ?? (line => console.log(line)); const fail = o.fail ?? (line => console.error(line));
  const [action = "list", target, ...rest] = o.args; const { flags } = o;
  const known = Object.hasOwn(FLAGS, action) ? FLAGS[action] : undefined;
  // `--limit` without a number, or a word too many, must not end as an access with other limits than the person meant.
  const typed = (name: string) => typeof flags[name] === "string" && flags[name] !== "" ? flags[name] as string : undefined;
  const number = (name: string) => { const v = typed(name); return v !== undefined && /^\d+(\.\d+)?$/.test(v) ? Number(v) : undefined; };
  const usage = () => { fail(t("Usage: {0}", LOCAL_ACCESS_SYNTAX)); return EXIT.USAGE; };
  if (!known || rest.length || Object.keys(flags).some(k => !known.includes(k) && !SHARED.includes(k)) || (action === "list") !== (target === undefined)) return usage();
  if (flags.json !== undefined && flags.json !== true) return usage();
  if (action === "give" && (!typed("models") || ["limit", "days"].some(k => flags[k] !== undefined && number(k) === undefined) || (flags.company !== undefined && !typed("company")))) return usage();

  let client = o.client;
  if (!client) {
    const paths = daemonPaths(); const live = runningDaemon(paths);
    if (!live) { fail(t("The daemon is not running. Start it: braavo daemon start")); return EXIT.GENERAL; }
    client = new DaemonClient({ port: live.port, token: ensureToken(paths) });
  }
  try {
    if (action === "give") {
      if (!(o.terminal ?? (process.stdin.isTTY === true && process.stdout.isTTY === true))) { fail(t("Access is given by a person in a terminal: the token is shown once, here.")); return EXIT.USAGE; }
      print(t("The computer now asks for your fingerprint or password. Look at the window it opens."));
      const given = await client.json<Given>("POST", "/local-access", {
        name: target, models: typed("models")!.split(",").map(m => m.trim()).filter(Boolean),
        ...(flags.limit === undefined ? {} : { limitUsd: number("limit") }), ...(flags.days === undefined ? {} : { days: number("days") }),
        ...(flags.company === undefined ? {} : { companyId: typed("company") }),
      });
      print(t("Given to “{0}”.", sanitize(given.access.name)));
      for (const line of meaning(given.access)) print(`  ${line}`);
      print(t("Address for tools that speak the OpenAI format: {0}", `${given.address}/v1`));
      print(t("Address for tools that speak the Anthropic format: {0}", String(given.address)));
      print(t("Token, shown only this once. Enter it in the tool as its API key:"));
      print(given.token);
      print(t("Take it back at any time: {0}", `braavo local-access take-back ${given.access.id}`));
      return EXIT.OK;
    }
    if (action === "take-back") {
      const done = await client.json<{ ended: number }>("DELETE", target === "all" ? "/local-access" : `/local-access/${encodeURIComponent(target)}`);
      print(flags.json === true ? JSON.stringify(done) : done.ended ? t("Taken back: {0}. It works at once, also for a running answer.", numberText(done.ended)) : t("Nothing to take back: it has ended already."));
      return EXIT.OK;
    }
    if (action === "calls") {
      const { calls } = await client.json<{ calls: CallView[] }>("GET", `/local-access/${encodeURIComponent(target)}`);
      if (flags.json === true) print(JSON.stringify({ calls }));
      else if (!calls.length) print(t("No calls yet."));
      else for (const c of calls) print(`${dateText(c.at)} · ${sanitize(c.model)} · ${moneyText(c.usd)} · ${callState(c)}`);
      return EXIT.OK;
    }
    const all = await client.json<{ address: string | null; access: AccessView[] }>("GET", "/local-access");
    if (flags.json === true) { print(JSON.stringify(all)); return EXIT.OK; }
    print(t("Address on this computer: {0}", all.address ?? "-"));
    if (!all.access.length) print(t("No other tool has access."));
    for (const a of all.access) {
      print(`${sanitize(a.name)} · ${stateText(a)}`);
      print(`  ${a.id} · ${sanitize(a.companyName ?? a.companyId)} · ${a.models.map(sanitize).join(", ")}`);
      print(`  ${t("{0} of {1} used in {2} calls", moneyText(a.spentUsd), moneyText(a.limitUsd), numberText(a.calls))}`);
    }
    return EXIT.OK;
  } catch (error) {
    if (!(error instanceof DaemonRequestError)) throw error;
    fail(error.status === 404 && error.code === undefined ? t("The running daemon has no local address for other tools. Start it again with the switch on.") : error.message);
    return error.status === 404 ? EXIT.NOT_FOUND : error.status === 400 ? EXIT.USAGE : EXIT.GENERAL;
  }
}
