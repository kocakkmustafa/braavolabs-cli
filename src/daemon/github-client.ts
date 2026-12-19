import { captureConfigOwner, isConfigOwnerCurrent, type Config } from "../forge/config";
import { executeGithubAction, GITHUB_TOKEN_KEY } from "./github-approval";
import type { Daemon } from "./server";

type Host = Parameters<typeof executeGithubAction>[1];
type Plan = Parameters<typeof executeGithubAction>[0];
export type InteractiveGithubSession = Pick<Host, "keys" | "configPath" | "config">;

function refuse(): never { throw new Error("GitHub action refused"); }

// In-process only. A bearer can survive daemon restarts, so also require the
// issuing instance. Consume before any await, including on a failed attempt.
export function bindGithubClient(issuer: Daemon, host: Host, input: Plan, client: Config) {
  const { config, configPath, keys, runs, store, signal } = host;
  if (!process.stdin.isTTY || !process.stderr.isTTY || !keys.secure || signal?.aborted ||
      store.stoppedAt() !== null) refuse();
  const owner = captureConfigOwner(config, configPath);
  const pinned: Config = { ...config };
  if (captureConfigOwner(client, configPath).nonce !== owner.nonce ||
      !owner.present || !owner.token?.trim() || captureConfigOwner(pinned, configPath).nonce !== owner.nonce) refuse();
  const credential = keys.get(GITHUB_TOKEN_KEY);
  if (!credential) refuse();
  const plan = Object.freeze({ ...input });
  // Keep the client, daemon owner and credential bound through every existing
  // #143 check, including the last synchronous check before dispatch.
  const boundKeys: Host["keys"] = {
    get secure() { return keys.secure; },
    get(key) {
      if (key !== GITHUB_TOKEN_KEY || keys.get(key) !== credential ||
          !isConfigOwnerCurrent(client) || !isConfigOwnerCurrent(pinned) ||
          JSON.stringify(input) !== JSON.stringify(plan)) refuse();
      return credential;
    },
  };
  // Cover Stop + resume between binding and the approval run's registration.
  const pending = runs.register("github-interactive");
  const expires = Date.now() + 60_000;
  let used = false;
  const release = () => {
    used = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", release);
    pending.signal.removeEventListener("abort", release);
    pending.end();
  };
  const timer = setTimeout(release, 60_000);
  timer.unref();
  pending.signal.addEventListener("abort", release, { once: true });
  signal?.addEventListener("abort", release, { once: true });
  return async (current: Daemon) => {
    if (used) refuse();
    release();
    if (issuer !== current || pending.signal.aborted || signal?.aborted || Date.now() >= expires) refuse();
    await executeGithubAction(plan, { ...host, keys: boundKeys });
  };
}
