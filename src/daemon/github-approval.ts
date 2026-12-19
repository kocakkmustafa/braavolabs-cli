import readline from "node:readline/promises";
import { randomUUID } from "node:crypto";

import { captureConfigOwner, isConfigOwnerCurrent, type Config } from "../forge/config";
import type { KeyStore } from "../forge/keys";
import type { RunRegistry } from "./runs";
import type { DaemonStore } from "./store";
import type { GithubAuth } from "./github";

export const GITHUB_TOKEN_KEY = "github-oauth";

// Only the interactive daemon host supplies these capabilities. Use the same
// registry and store as stopEverything. Never deserialize them from a request.
interface GithubHost {
  runs: RunRegistry;
  store: DaemonStore;
  keys: Pick<KeyStore, "get" | "secure">;
  config: Config;
  configPath?: string;
  signal?: AbortSignal;
}

async function confirmLocal(preview: string, challenge: string, signal: AbortSignal) {
  requireValid(process.stdin.isTTY && process.stderr.isTTY && !signal.aborted);
  const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    const cancelled = new Promise<never>((_, reject) => {
      prompt.once("close", () => reject());
      prompt.once("SIGINT", () => reject());
      signal.addEventListener("abort", () => reject(), { once: true });
    });
    return await Promise.race([
      cancelled,
      prompt.question(preview + "\nType " + challenge + " to continue: ", { signal }),
    ]);
  } finally {
    prompt.close();
  }
}

interface CreateBranch {
  action: "create-branch";
  repo: string;
  branch: string;
  commit: string;
}

const inspect = `query($owner:String!, $name:String!, $ref:String!, $oid:GitObjectID!) {
  viewer { id login }
  repository(owner:$owner, name:$name) {
    id nameWithOwner viewerPermission isArchived
    ref(qualifiedName:$ref) { id }
    object(oid:$oid) { __typename oid }
  }
}`;

// createRef is create-only. Pin the repository node and commit, never resolve a
// mutable source branch or update/force an existing destination after review.
const create = `mutation($input:CreateRefInput!) {
  createRef(input:$input) { ref { prefix name target { oid } } }
}`;

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("GitHub action refused");
}

function snapshot(input: CreateBranch) {
  const { action, repo, branch, commit } = input;
  requireValid(Object.keys(input).sort().join(",") === "action,branch,commit,repo");
  requireValid(action === "create-branch" && typeof repo === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(repo));
  requireValid(typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit));
  requireValid(typeof branch === "string" && branch.length <= 200 &&
    branch.split("/").every(part => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part) &&
      !part.includes("..") && !part.endsWith(".") && !part.endsWith(".lock")));
  return { action, repo, branch, commit };
}

/** Single-use, local interactive GitHub client. No generic request, event approval,
 * cached decision or retry. Keep unimplemented operations closed. */
export async function executeGithubAction(input: CreateBranch, host: GithubHost): Promise<void> {
  const controller = new AbortController();
  let run: ReturnType<RunRegistry["register"]> | undefined;
  const deadline = Date.now() + 60_000;
  const timer = setTimeout(() => controller.abort(), 60_000);
  let dispatched = false;
  try {
    requireValid(process.stdin.isTTY && process.stderr.isTTY);
    const { runs, store, keys, config, configPath } = host;
    run = runs.register("github-create-ref");
    const signal = AbortSignal.any([controller.signal, run.signal, ...(host.signal ? [host.signal] : [])]);
    requireValid(!signal.aborted && store.stoppedAt() === null && keys.secure === true);
    // Keep a private generation snapshot even if the host later saves its config in place.
    const identity = captureConfigOwner(config, configPath);
    requireValid(identity.present && typeof identity.token === "string" && identity.token.trim());
    const pinned = { ...config };
    requireValid(captureConfigOwner(pinned, configPath).nonce === identity.nonce);
    const raw = keys.get(GITHUB_TOKEN_KEY);
    requireValid(raw);
    const { login, access: token, refresh, expiresAt } = JSON.parse(raw) as GithubAuth;
    const plan = snapshot(input);
    const { action, repo, branch, commit } = plan;
    const [owner, name] = repo.split("/");
    const ref = "refs/heads/" + branch;
    requireValid(typeof login === "string" && /^[a-zA-Z0-9-]{1,39}$/.test(login) &&
      typeof token === "string" && /^[A-Za-z0-9_.-]+$/.test(token));
    const secrets = [token, refresh, identity.token, identity.refreshToken];
    const safe = (value: string) => !secrets.some(secret => secret && value.includes(secret)) &&
      !/(?:github_pat_|gh[pousr]_)[a-zA-Z0-9_]{20,}/i.test(value);
    requireValid([repo, ref, login, commit].every(safe));
    function check() {
      requireValid(JSON.stringify(snapshot(input)) === JSON.stringify(plan) &&
        keys.secure === true && keys.get(GITHUB_TOKEN_KEY) === raw &&
        isConfigOwnerCurrent(pinned) && isConfigOwnerCurrent(config) &&
        config.token === identity.token && config.apiUrl === identity.apiUrl &&
        config.refreshToken === identity.refreshToken && store.stoppedAt() === null &&
        (expiresAt === undefined || (typeof expiresAt === "string" && Date.parse(expiresAt) > Date.now())) &&
        !signal.aborted && Date.now() < deadline);
    }
    async function request(query: string, variables: object) {
      const body = JSON.stringify({ query, variables });
      check();
      dispatched = query === create;
      const response = await fetch("https://api.github.com/graphql", {
        method: "POST", redirect: "error", signal, body,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      });
      requireValid(response.status === 200);
      const result = await response.json() as any;
      requireValid(!result.errors && result.data);
      return result.data;
    }
    async function read() {
      const { viewer, repository: r } = await request(inspect, { owner, name, ref, oid: commit });
      check();
      for (const id of [viewer.id, r.id]) requireValid(typeof id === "string" && /^[\w=-]{1,128}$/.test(id));
      requireValid(viewer.login === login && r.nameWithOwner === repo && r.isArchived === false &&
        ["WRITE", "MAINTAIN", "ADMIN"].includes(r.viewerPermission) && r.ref === null &&
        r.object.__typename === "Commit" && r.object.oid === commit);
      return { actor: viewer.id, repositoryId: r.id, permission: r.viewerPermission };
    }
    const target = await read();
    const challenge = "approve " + randomUUID();
    const preview = [
      "GitHub " + login + " (" + target.actor + ") · " + repo + " (" + target.repositoryId + ")",
      action + " " + ref + " at commit " + commit,
      "Creates a remote branch visible to repository readers. May trigger workflows, spending and deployments.",
    ].join("\n");
    requireValid(safe(preview));
    const answer = await confirmLocal(preview, challenge, signal);
    requireValid(answer === challenge);
    requireValid(JSON.stringify(await read()) === JSON.stringify(target));
    const result = await request(create, { input: { repositoryId: target.repositoryId, name: ref, oid: commit } });
    const created = result.createRef.ref;
    requireValid(created.prefix === "refs/heads/" && created.name === branch && created.target.oid === commit);
  } catch {
    // Never surface OAuth credentials, provider errors or untrusted payloads.
    throw new Error(dispatched ? "GitHub outcome unknown. Check the branch before retrying." : "GitHub action refused");
  } finally {
    clearTimeout(timer);
    controller.abort();
    run?.end();
  }
}
