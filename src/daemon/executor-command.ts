import { realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../forge/config";
import { t } from "../forge/locale";
import type { SecretBackend } from "../forge/secret-store";
import type { CompletionAuthority } from "./code-completion";
import { apiCompletionRequest, closureDigest, codingCompletionEnabled, httpCompletionAuthority } from "./code-completion-http";
import { DISPATCH_PINS } from "./executor-dispatch-pins";
import { effectJournal } from "./executor-journal";
import { executorClient, type ExecutorResult, type Offer } from "./executor-client";
import { apiExecutorRequest, executorEnabled, executorKeyStore, ExecutorError, sessionActor } from "./executor-key-store";
import { remoteEffects, type RemoteRun } from "./executor-remote";
import { RemoteExecGate } from "./remote-exec-authority";
import { textDigest } from "./turn-rewind";

// EK2-04 b: `braavo executor ...`, reachable only with BRAAVO_EXECUTOR=1.
export const EXECUTOR_SYNTAX = "braavo executor status | enroll --yes | revoke --yes | recover | run <runId> <ssh:target|docker-exec:container|docker-run:image>...";

type Fetch = Parameters<typeof apiExecutorRequest>[1];
export interface ExecutorCommandOptions {
  cfg: Config;
  configDir: string;
  args: readonly string[];
  yes: boolean;
  print: (line: string) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: Fetch;
  backend?: SecretBackend;
  pins?: Readonly<Record<string, string>>;
  run?: RemoteRun;
  find?: () => string | undefined;
  /** How long to wait for the run's step to be offered. */
  offerWaitMs?: number;
}

const visible = (text: string) => text.replace(/[^\P{C}\n\t]/gu, "");
/** The sentence for a refusal; the reason code stays visible for a report. */
function refusal(reason: string): string {
  switch (reason) {
    case "no_dispatch_key": return t("Nothing was run: this release has no platform dispatch key. ({0})", reason);
    case "no_offer": return t("Nothing was run: no step was offered in time. ({0})", reason);
    case "stopped": return t("Nothing was run: you stopped it before the start. ({0})", reason);
    case "claim_refused": case "effect_refused":
      return t("Nothing was run: the server refused to give this computer the step. ({0})", reason);
    case "claim_unknown": case "not_acknowledged": case "lease_lost":
      return t("Nothing was run: the connection to the server was lost. ({0})", reason);
    case "no_grant": case "too_late": case "expired": case "proof_time":
      return t("Nothing was run: the approval did not come in time or expired. ({0})", reason);
    case "malformed": case "unknown_key": case "bad_signature": case "other_computer": case "other_assignment": case "other_attempt": case "step_changed":
      return t("Nothing was run: the step from the server could not be verified. ({0})", reason);
    case "target_not_allowed_here": return t("Nothing was run: the step's target is not one you named here. ({0})", reason);
    case "program_missing": return t("Nothing was run: ssh or docker is not installed in a standard place. ({0})", reason);
    case "journal_unavailable": return t("Nothing was run: the local safety record could not be written. ({0})", reason);
    default: return t("Nothing was run: this computer does not accept the step's command. ({0})", reason);
  }
}
function describe(r: ExecutorResult): string {
  switch (r.status) {
    case "not_run": return refusal(r.reason);
    case "succeeded": return t("The command succeeded and the server recorded it. Effect {0}", r.effectId);
    case "failed": return t("The command ended with an error. The server recorded the failure. Effect {0}", r.effectId);
    case "unknown": return t("The result is UNKNOWN. The command may have run. It will not be run again; check the target yourself. Effect {0}", r.effectId);
    case "abandoned": return t("The owner closed this step as abandoned. Whether the command ran is unknown. Effect {0}", r.effectId);
  }
}

/** Exit status 0 only for a success the server recorded, or a finished management action. */
export async function executorCommand(o: ExecutorCommandOptions): Promise<0 | 1 | 2 | 4> {
  const { print } = o;
  if (!executorEnabled(o.env)) { print(t("Computer execution is off.")); return 1; }
  const [action, runId, ...targets] = o.args;
  if (!["status", "enroll", "revoke", "recover", "run"].includes(action) || (action !== "run" && o.args.length !== 1) ||
      (action === "run" && (!/^[A-Za-z0-9_-]{1,64}$/.test(runId ?? "") || !targets.length || !targets.every(x => /^(ssh|docker-exec|docker-run):./.test(x))))) {
    print(t("Usage: {0}", EXECUTOR_SYNTAX));
    return 2;
  }
  if ((action === "enroll" || action === "revoke") && !o.yes) {
    print(t("This changes which computers may run steps for your account. Repeat with --yes: {0}", `braavo executor ${action} --yes`));
    return 4;
  }
  const request = apiExecutorRequest(o.cfg, o.fetchImpl);
  const actor = await sessionActor(o.cfg, o.fetchImpl);
  const keys = executorKeyStore({ apiUrl: o.cfg.apiUrl, actor, request, backend: o.backend });
  if (action === "enroll") { print(t("This computer is enrolled: {0}", (await keys.enroll()).computerId)); return 0; }
  if (action === "revoke") { print(await keys.revoke() ? t("This computer is revoked and its key removed.") : t("This computer is not enrolled.")); return 0; }

  const identity = keys.open();
  if (!identity) { print(t("This computer is not enrolled. Run: {0}", "braavo executor enroll --yes")); return action === "status" ? 0 : 1; }
  const pins = o.pins ?? DISPATCH_PINS;
  if (action === "status") {
    print(t("This computer is enrolled: {0}", identity.computerId));
    if (!Object.keys(pins).length) print(t("This release has no platform dispatch key, so it refuses every step."));
    return 0;
  }
  const journal = effectJournal(join(o.configDir, "executor", identity.computerId));
  const client = executorClient({
    identity, request, pins, journal, signal: o.signal,
    prepare: remoteEffects({ computerId: identity.computerId, gate: new RemoteExecGate(identity.computerId), targets, run: o.run, find: o.find,
      onStart: command => print(`${t("Running: {0}", visible(command))}\n${t("Ctrl-C does not stop it any more.")}`),
      // Marked line by line, so remote output cannot pass for this command's own verdict.
      onOutput: text => { if (text) print(visible(text).trimEnd().split("\n").map(l => `| ${l}`).join("\n")); } }),
  });
  const earlier = await client.recover();
  for (const r of earlier) print(t("Earlier step: {0}", describe(r)));
  if (action === "recover") return earlier.some(r => r.status === "unknown") ? 1 : 0;

  if (!Object.keys(pins).length) { print(refusal("no_dispatch_key")); return 1; }
  print(t("Waiting for the step. Approve it on your phone when asked."));
  const until = performance.now() + (o.offerWaitMs ?? 600_000);
  let offer: Offer | undefined;
  while (!(offer = (await client.offers(runId))[0])) {
    if (o.signal?.aborted || performance.now() > until) { print(refusal(o.signal?.aborted ? "stopped" : "no_offer")); return 1; }
    await delay(2_000, undefined, { signal: o.signal }).catch(() => undefined);
  }
  const result = await client.run(offer);
  print(describe(result));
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
