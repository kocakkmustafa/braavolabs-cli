import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { endAllAccess } from "./gateway-store";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../forge/config";
import { t } from "../forge/locale";
import type { GrantAsk } from "../forge/relay-owner";
import type { SecretBackend } from "../forge/secret-store";
import type { CompletionAuthority } from "./code-completion";
import { apiCompletionRequest, closureDigest, codingCompletionEnabled, httpCompletionAuthority } from "./code-completion-http";
import { DISPATCH_PINS } from "./executor-dispatch-pins";
import { effectJournal } from "./executor-journal";
import { executorClient, type ExecutorResult, type Offer } from "./executor-client";
import { apiExecutorRequest, enrollmentCode, executorEnabled, executorKeyStore, ExecutorError, sessionActor } from "./executor-key-store";
import { dockerSocket } from "./executor-docker";
import { findRemoteTool, remoteEffects, type ContainerRun, type RemoteRun } from "./executor-remote";
import { RemoteExecGate, type RemoteKind } from "./remote-exec-authority";
import { textDigest } from "./turn-rewind";

// EK2-04 b: `braavo executor ...`, reachable only with BRAAVO_EXECUTOR=1.
/** The window that holds the phone link. Its daemon asks the phone; this command never sees the link's credential. */
export const PHONE_LINK = "BRAAVO_EXECUTOR=1 BRAAVO_PAIRING_OWNER=1 braavo daemon run --relay --pair-owner";
export const EXECUTOR_SYNTAX = "braavo executor status | enroll --yes | revoke --yes | recover | release <runId> --yes | run <runId> <ssh:target|docker-run:image|docker-exec:container>...";

type Fetch = Parameters<typeof apiExecutorRequest>[1];
export interface ExecutorCommandOptions {
  cfg: Config;
  configDir: string;
  args: readonly string[];
  yes: boolean;
  /** `--code`: finishes an enrollment that waits for the e-mailed code. */
  code?: string | boolean;
  /** Asks the person for that code; absent without a terminal. */
  askCode?: (question: string) => Promise<string>;
  print: (line: string) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: Fetch;
  backend?: SecretBackend;
  pins?: Readonly<Record<string, string>>;
  run?: RemoteRun;
  find?: () => string | undefined;
  exec?: ContainerRun;
  socket?: () => string | undefined;
  /** Asks the owner's phone through the daemon that holds the phone link (EK2-04). */
  ask?: (assignmentId: string, requestId: string) => Promise<GrantAsk>;
  /** Width of the terminal; the real one when absent. */
  columns?: number;
  /** How long to wait for the run's step to be offered. */
  offerWaitMs?: number;
}

const visible = (text: string) => text.replace(/[^\P{C}\n\t]/gu, "");
/** Every line on the screen begins with the mark, also where the terminal would break a long one. */
export function marked(text: string, columns = 0): string {
  const room = columns > 12 ? columns - 2 : Infinity;
  return text.split("\n").flatMap(line => {
    const rows = [""];
    let used = 0;
    for (const c of line.replaceAll("\t", "    ")) {
      const width = c <= "~" ? 1 : 2; // at most two columns for any character
      if (used + width > room) { rows.push(""); used = 0; }
      rows[rows.length - 1] += c;
      used += width;
    }
    return rows.map(r => `| ${r}`);
  }).join("\n");
}
/** The sentence for a refusal; the reason code stays visible for a report. */
function refusal(reason: string): string {
  switch (reason) {
    case "no_dispatch_key": return t("Nothing was run: this release has no platform dispatch key. ({0})", reason);
    case "no_offer": return t("Nothing was run: no step was offered in time. ({0})", reason);
    case "stopped": return t("Nothing was run: you stopped it before the start. ({0})", reason);
    case "claim_refused": case "effect_refused":
      return t("Nothing was run: the server refused to give this computer the step. ({0})", reason);
    case "claim_unknown": case "not_acknowledged": case "lease_lost":
      return t("Nothing was run: the connection was lost or the server ended the assignment. ({0})", reason);
    case "no_grant": case "too_late": case "expired":
      return t("Nothing was run: the approval did not come in time or expired. ({0})", reason);
    case "malformed": case "other_version": case "unknown_key": case "bad_signature": case "other_computer": case "other_assignment": case "other_attempt": case "step_changed": case "proof_time":
      return t("Nothing was run: the step from the server could not be verified. ({0})", reason);
    case "target_not_allowed_here": return t("Nothing was run: the step's target is not one you named here. ({0})", reason);
    case "program_missing": return t("Nothing was run: ssh or docker is not installed in a standard place. ({0})", reason);
    case "docker_missing": return t("Nothing was run: Docker is not running on this computer. ({0})", reason);
    case "journal_unavailable": return t("Nothing was run: the local safety record could not be written. ({0})", reason);
    default: return t("Nothing was run: this computer does not accept the step's command. ({0})", reason);
  }
}
function describe(r: ExecutorResult): string {
  switch (r.status) {
    case "not_run": return refusal(r.reason);
    case "succeeded": return t("The command succeeded and the server recorded it. Effect {0}", r.effectId);
    case "failed": return t("The command failed or could not start. The server recorded the failure. Effect {0}", r.effectId);
    case "unknown": return t("The result is UNKNOWN. The command may have run. Check the target yourself before you allow it again. Effect {0}", r.effectId);
    case "abandoned": return t("The owner closed this step as abandoned. Whether the command ran is unknown. Effect {0}", r.effectId);
  }
}

/** Exit status 0 only for a success the server recorded, or a finished management action. */
export async function executorCommand(o: ExecutorCommandOptions): Promise<0 | 1 | 2 | 4> {
  const { print } = o;
  if (!executorEnabled(o.env)) { print(t("Computer execution is off.")); return 1; }
  const [action, runId, ...targets] = o.args;
  const named = action === "run" || action === "release";
  if (!["status", "enroll", "revoke", "recover", "release", "run"].includes(action) || (!named && o.args.length !== 1) ||
      (named && !/^[A-Za-z0-9_-]{1,64}$/.test(runId ?? "")) || (action === "release" && targets.length) ||
      (action === "run" && ( !targets.length || !targets.every(x => /^(ssh|docker-run|docker-exec):./.test(x))))) {
    print(t("Usage: {0}", EXECUTOR_SYNTAX));
    return 2;
  }
  const code = action === "enroll" ? o.code : undefined;
  if (code !== undefined && (typeof code !== "string" || !enrollmentCode.test(code))) {
    print(t("Usage: {0}", "braavo executor enroll --yes --code <8 digits>"));
    return 2;
  }
  if ((action === "enroll" || action === "revoke") && !o.yes) {
    print(t("This changes which computers may run steps for your account. Repeat with --yes: {0}", `braavo executor ${action} --yes`));
    return 4;
  }
  const request = apiExecutorRequest(o.cfg, o.fetchImpl);
  const actor = await sessionActor(o.cfg, o.fetchImpl);
  const keys = executorKeyStore({ apiUrl: o.cfg.apiUrl, actor, request, backend: o.backend });
  if (action === "enroll") { print(t("This computer is enrolled: {0}", (await keys.enroll({ code, ask: o.askCode })).computerId)); return 0; }
  if (action === "revoke") {
    // First, so that nothing is sent while the server is asked; a file that cannot be read must not keep the computer enrolled.
    let ended = true;
    try { endAllAccess(join(o.configDir, "daemon"), "computer-removed"); } catch { ended = false; }
    print(await keys.revoke() ? t("This computer is revoked and its key removed.") : t("This computer is not enrolled."));
    if (!ended) print(t("The access of other tools could not be ended in its file. Run braavo logout again."));
    return ended ? 0 : 1;
  }

  const identity = keys.open();
  if (!identity) { print(t("This computer is not enrolled. Run: {0}", "braavo executor enroll --yes")); return action === "status" ? 0 : 1; }
  const pins = o.pins ?? DISPATCH_PINS;
  if (action === "status") {
    print(t("This computer is enrolled: {0}", identity.computerId));
    if (!Object.keys(pins).length) print(t("This release has no platform dispatch key, so it refuses every step."));
    return 0;
  }
  const journal = effectJournal(join(o.configDir, "executor", identity.computerId));
  // One request id for the one assignment of this start: the server prompts once for it, so an ask whose answer was
  // lost is repeated with the same id and can never reach the phone twice.
  const requestId = randomUUID();
  let told = false, refusals = 0;
  const askGrant = o.ask && (async (assignmentId: string) => {
    const asked = await o.ask!(assignmentId, requestId).catch((): GrantAsk => "lost");
    if (o.signal?.aborted) return "retry" as const; // the step is given back already: no word that asks for a yes
    if (asked === "unsupported") return "stop" as const;
    if (asked === "sent") { print(t("Your phone was asked. Read the command there and approve it.")); return "sent" as const; }
    // The first refusal is often only the server's dispatch that is not there yet.
    if (asked === "refused" && ++refusals === 2) {
      print(t("The server did not send the request to your phone, or it is already there. Look at your phone and check that it is linked. Trying again."));
    }
    if (asked === "unavailable" && !told) {
      told = true;
      print(t("Your phone was not asked: no phone link is open on this computer. Stop a running daemon and open the link in another window: {0}", PHONE_LINK));
      print(t("The phone link closes 5 minutes after you open it."));
    }
    return "retry" as const;
  });
  const client = executorClient({
    onGiveBack: () => print(t("Nothing was run. Giving the step back to the server.")),
    askGrant, identity, request, pins, journal, signal: o.signal,
    prepare: remoteEffects({ computerId: identity.computerId, gate: new RemoteExecGate(identity.computerId), targets, run: o.run, find: o.find, exec: o.exec, socket: o.socket,
      onStart: command => print(`${t("Running: {0}", visible(command))}\n${t("Ctrl-C does not stop it any more.")}`),
      // Marked line by line, so remote output cannot pass for this command's own verdict.
      onOutput: text => { if (text) print(marked(visible(text).trimEnd(), o.columns ?? process.stdout.columns)); } }),
  });
  const again = `braavo executor release ${runId} --yes`;
  // First what this computer knows: a recorded success is reported, never released as unknown.
  const earlier = await client.recover();
  for (const r of earlier) print(t("Earlier step: {0}", describe(r)));
  if (action === "release") {
    const open = await client.openEffects(runId);
    if (!open) { print(t("The open steps could not be read. Nothing was changed.")); return 1; }
    if (!open.length) { print(t("This computer holds no open step of this run.")); return 0; }
    const reported = (id: string) => t("Not released: this computer knows the result, but the server has not taken it yet. Try again later: {0}", id);
    for (const e of open) print(client.known(e.effectId) ? reported(e.effectId) : t("Open step, result unknown: {0}", e.effectId));
    if (open.every(e => client.known(e.effectId))) return 1; // nothing that --yes could release
    if (!o.yes) {
      print(t("Releasing does not undo anything: the command may already have run or may still be running. Check the target first, then repeat with --yes: {0}", again));
      return 4;
    }
    let all = true;
    for (const e of open) {
      if (client.known(e.effectId)) {
        all = false;
        print(reported(e.effectId));
        continue;
      }
      const done = await client.release(e);
      all &&= done;
      print(done ? t("Released. The run can be tried again: {0}", e.effectId) : t("Not released. Wait until the step has ended, then try again: {0}", e.effectId));
    }
    return all ? 0 : 1;
  }
  if (action === "recover") return earlier.some(r => r.status === "unknown") ? 1 : 0;

  if (!Object.keys(pins).length) { print(refusal("no_dispatch_key")); return 1; }
  // Before anybody is asked: without its program the step could only be taken and lost.
  const find: (kind: RemoteKind) => string | undefined = o.find ?? findRemoteTool;
  for (const x of targets) {
    if (x.startsWith("docker-exec:") ? !(o.socket ?? dockerSocket)() : !find(x.startsWith("ssh:") ? "ssh" : "docker")) {
      print(refusal(x.startsWith("docker-exec:") ? "docker_missing" : "program_missing"));
      return 1;
    }
  }
  print(t("Waiting for the step. Approve it on your phone when asked."));
  const until = performance.now() + (o.offerWaitMs ?? 600_000);
  let offer: Offer | undefined;
  // A click or a text for an app belongs to the desktop: claimed here it would be lost.
  while (!(offer = (await client.offers(runId)).find(x => !x.about?.effect))) {
    if (o.signal?.aborted || performance.now() > until) { print(refusal(o.signal?.aborted ? "stopped" : "no_offer")); return 1; }
    await delay(2_000, undefined, { signal: o.signal }).catch(() => undefined);
  }
  const result = await client.run(offer);
  print(describe(result));
  if (result.status === "unknown" || (result.status === "not_run" && result.stuck)) {
    print(t("The step stays open on the server and blocks a new try of it. To release it: {0}", again));
  }
  return result.status === "succeeded" ? 0 : 1;
}

// KOD-09: the CompletionAuthority of a local coding session, signed with the
// enrolled executor key. Undefined while BRAAVO_CODING_COMPLETION is not "1".
// The flag without an enrolled key is an error before any model turn, because
// a session's identity includes its authority and cannot change on resume.
export async function localCompletion(o: {
  cfg: Config; folder: string; root: string; id: string; env?: NodeJS.ProcessEnv; fetchImpl?: Fetch; backend?: SecretBackend;
}): Promise<CompletionAuthority | undefined> {
  if (!codingCompletionEnabled(o.env)) return undefined;
  const actor = await sessionActor(o.cfg, o.fetchImpl);
  const signer = executorKeyStore({ apiUrl: o.cfg.apiUrl, actor, request: apiExecutorRequest(o.cfg, o.fetchImpl), backend: o.backend }).open();
  if (!signer) throw new ExecutorError(t("Completion notices need this computer to be enrolled."));
  return httpCompletionAuthority({
    tenantId: actor.tenantId, account: actor.userId, run: o.id,
    // Two computers or folders may use the same session id: each is its own attempt.
    // The real folder, as codeSession binds it: a link to it is not another attempt.
    attempt: textDigest(JSON.stringify([signer.computerId, realpathSync(o.root)])),
    signer, env: o.env, workHash: () => closureDigest(o.folder, o.id), request: apiCompletionRequest(o.cfg, o.fetchImpl),
  });
}
