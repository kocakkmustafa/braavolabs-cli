import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../forge/config";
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

// EK2-04 b: `braavo executor ...`, reachable only with BRAAVO_EXECUTOR=1. The
// texts are English until the feature is turned on (docs/executor-client.md).
export const EXECUTOR_USAGE = "usage: braavo executor status | enroll --yes | revoke --yes | recover | run <runId> <ssh:target|docker-exec:container|docker-run:image>...";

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
function describe(r: ExecutorResult): string {
  if (r.status === "not_run") return `Nothing was run (${r.reason}).`;
  const text = {
    succeeded: "The command succeeded and the server recorded it.",
    failed: "The command ended with an error. The server recorded the failure.",
    unknown: "The result is UNKNOWN. The command may have run. It will not be run again; check the target yourself.",
    abandoned: "The owner closed this step as abandoned. Whether the command ran is unknown.",
  }[r.status];
  return `${text} Effect ${r.effectId}`;
}

/** Exit status 0 only for a success the server recorded, or a finished management action. */
export async function executorCommand(o: ExecutorCommandOptions): Promise<0 | 1 | 2 | 4> {
  const { print } = o;
  if (!executorEnabled(o.env)) { print("Computer execution is off."); return 1; }
  const [action, runId, ...targets] = o.args;
  if (!["status", "enroll", "revoke", "recover", "run"].includes(action) || (action !== "run" && o.args.length !== 1) ||
      (action === "run" && (!/^[A-Za-z0-9_-]{1,64}$/.test(runId ?? "") || !targets.length || !targets.every(x => /^(ssh|docker-exec|docker-run):./.test(x))))) {
    print(EXECUTOR_USAGE);
    return 2;
  }
  if ((action === "enroll" || action === "revoke") && !o.yes) {
    print(`This changes which computers may run steps for your account. Repeat with --yes: braavo executor ${action} --yes`);
    return 4;
  }
  const request = apiExecutorRequest(o.cfg, o.fetchImpl);
  const actor = await sessionActor(o.cfg, o.fetchImpl);
  const keys = executorKeyStore({ apiUrl: o.cfg.apiUrl, actor, request, backend: o.backend });
  if (action === "enroll") { print(`This computer is enrolled: ${(await keys.enroll()).computerId}`); return 0; }
  if (action === "revoke") { print(await keys.revoke() ? "This computer is revoked and its key removed." : "This computer is not enrolled."); return 0; }

  const identity = keys.open();
  if (!identity) { print("This computer is not enrolled. Run: braavo executor enroll --yes"); return action === "status" ? 0 : 1; }
  const pins = o.pins ?? DISPATCH_PINS;
  if (action === "status") {
    print(`This computer is enrolled: ${identity.computerId}`);
    if (!Object.keys(pins).length) print("This release has no platform dispatch key, so it refuses every step.");
    return 0;
  }
  const journal = effectJournal(join(o.configDir, "executor", identity.computerId));
  const client = executorClient({
    identity, request, pins, journal, signal: o.signal,
    prepare: remoteEffects({ computerId: identity.computerId, gate: new RemoteExecGate(identity.computerId), targets, run: o.run, find: o.find,
      onStart: command => print(`Running: ${visible(command)}\nCtrl-C does not stop it any more.`),
      // Marked line by line, so remote output cannot pass for this command's own verdict.
      onOutput: text => { if (text) print(visible(text).trimEnd().split("\n").map(l => `| ${l}`).join("\n")); } }),
  });
  const earlier = await client.recover();
  for (const r of earlier) print(`Earlier step: ${describe(r)}`);
  if (action === "recover") return earlier.some(r => r.status === "unknown") ? 1 : 0;

  if (!Object.keys(pins).length) { print("Nothing was run (no_dispatch_key). This release has no platform dispatch key."); return 1; }
  print("Waiting for the step. Approve it on your phone when asked.");
  const until = performance.now() + (o.offerWaitMs ?? 600_000);
  let offer: Offer | undefined;
  while (!(offer = (await client.offers(runId))[0])) {
    if (o.signal?.aborted || performance.now() > until) { print("Nothing was run (no_offer)."); return 1; }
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
  if (!signer) throw new ExecutorError("Completion notices need this computer to be enrolled.");
  return httpCompletionAuthority({
    tenantId: actor.tenantId, account: actor.userId, run: o.id,
    // Two computers or folders may use the same session id: each is its own attempt.
    attempt: textDigest(JSON.stringify([signer.computerId, resolve(o.root)])),
    signer, env: o.env, workHash: () => closureDigest(o.folder, o.id), request: apiCompletionRequest(o.cfg, o.fetchImpl),
  });
}
