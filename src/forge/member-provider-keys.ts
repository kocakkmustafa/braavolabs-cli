// EKP-03 b: `braavo member-key` — a team member registers, replaces or deletes
// their OWN provider key for one team. Platform contract (EKP-03, flag
// MEMBER_PROVIDER_KEYS):
//   GET    /member-provider-keys/:companyId            -> { providers: [...] }
//   PUT    /member-provider-keys/:companyId/:provider  { apiKey } -> 204
//   DELETE /member-provider-keys/:companyId/:provider  -> 204
// Tenant and user come only from our session bearer; there is no owner field.
//
// The key is read from a hidden prompt or redirected stdin, never from a flag
// or the environment (shell history, `ps`). It is sent once in the PUT body and
// is not stored, echoed, logged, or put into an error or JSON output.
//
// OFF by default: the command does not exist unless BRAAVO_MEMBER_PROVIDER_KEYS=1.
import { ApiError, apiFetch } from "./client";
import type { Config } from "./config";
import { emit, requireConfirmation, type Flags } from "./output";

export const MEMBER_PROVIDER_KEYS_ENABLED = false;
export const memberProviderKeysEnabled = (env: NodeJS.ProcessEnv = process.env) =>
  MEMBER_PROVIDER_KEYS_ENABLED || env.BRAAVO_MEMBER_PROVIDER_KEYS === "1";

export const MEMBER_PROVIDERS = [
  "ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ", "OPENROUTER", "DEEPSEEK", "KIMI", "QWEN", "CEREBRAS", "ZHIPU",
] as const;
type Provider = (typeof MEMBER_PROVIDERS)[number];
const TEAM_ID = /^(?!\.{1,2}$)[^\s/?#%\\]{1,256}$/;
export const validMemberKey = (v: string) => /^[!-~]{1,8192}$/.test(v);

export const USAGE = "usage: braavo member-key list --team <id> [--json] | set --team <id> --provider <NAME> --yes (key from hidden prompt or stdin) | delete --team <id> --provider <NAME> --yes";

/** Carries a clear, fixed message only: never server text and never the key. */
export class MemberKeyCliError extends Error {
  constructor(message: string, readonly kind: "usage" | "auth" | "not_found" | "api") { super(message); this.name = "MemberKeyCliError"; }
}

function explain(e: unknown): MemberKeyCliError {
  if (e instanceof MemberKeyCliError) return e;
  if (e instanceof ApiError) {
    if (e.status === 401) return new MemberKeyCliError("Not logged in or session expired. Run: braavo login", "auth");
    if (e.status === 429) return new MemberKeyCliError("Too many attempts. Wait a minute and try again.", "api");
    if (e.status === 400) return new MemberKeyCliError("The key was refused. Keys have no spaces and are at most 8192 characters.", "usage");
    if (e.status === 404) return e.message === "Member credential unavailable"
      ? new MemberKeyCliError("You are not a member of this team, or the team does not exist. Nothing was changed.", "not_found")
      : new MemberKeyCliError("Member keys are not available on this server yet.", "not_found");
  }
  // Safety refusals keep their own message and exit code (main handles them).
  if (e instanceof Error && (e.name === "UntrustedHostError" || e.name === "SessionChangedError" || e.name === "ConfirmationRequiredError")) throw e;
  // Other transport errors are not safe to render verbatim.
  return new MemberKeyCliError("Request failed. Check the state before retrying.", "api");
}

export async function runMemberKey(
  cfg: Config, args: string[], flags: Flags,
  io: { readKey: () => Promise<string>; fetchImpl?: Parameters<typeof apiFetch>[1]["fetchImpl"]; enabled?: () => boolean },
): Promise<void> {
  if (!(io.enabled ?? memberProviderKeysEnabled)()) throw new MemberKeyCliError("Member keys are not available.", "usage");
  const [op, ...rest] = args;
  const known = ["team", "provider", "yes", "json", "approval", "api", "allow-custom-host"];
  // A key on the command line would land in shell history and process lists.
  const bad = Object.keys(flags).find(k => !known.includes(k.split("=")[0]));
  if (bad !== undefined) throw new MemberKeyCliError(["key", "api-key", "apikey"].includes(bad.split("=")[0])
    ? "Never pass a key as a flag. Run the command without it and enter the key at the prompt or on stdin."
    : USAGE, "usage");
  const team = typeof flags.team === "string" ? flags.team : "";
  const provider = typeof flags.provider === "string" ? flags.provider.toUpperCase() : "";
  if (rest.length || !team || !TEAM_ID.test(team) || (op !== "list" && op !== "set" && op !== "delete"))
    throw new MemberKeyCliError(USAGE, "usage");
  const base = `/member-provider-keys/${encodeURIComponent(team)}`;
  const call = (path: string, method: string, body?: unknown) =>
    apiFetch(path, { cfg, method, body, fetchImpl: io.fetchImpl }).catch(e => { throw explain(e); });

  if (op === "list") {
    const r = await call(base, "GET") as { providers?: unknown } | null;
    if (!r || !Array.isArray(r.providers)) throw new MemberKeyCliError("Unexpected server answer.", "api");
    const providers = r.providers.filter((p): p is Provider => (MEMBER_PROVIDERS as readonly unknown[]).includes(p));
    return emit(flags, { team, providers }, () => providers.length ? providers.join("\n") : "No key registered by you for this team.");
  }
  if (!(MEMBER_PROVIDERS as readonly string[]).includes(provider)) throw new MemberKeyCliError(USAGE, "usage");
  if (op === "delete") {
    requireConfirmation(flags, `delete your ${provider} key for team ${team}`);
    await call(`${base}/${provider}`, "DELETE");
    return emit(flags, { team, provider, deleted: true }, () => `Deleted your ${provider} key for this team.`);
  }
  requireConfirmation(flags, `save your ${provider} key for team ${team} (replaces an existing one)`);
  let key = await io.readKey();
  if (!validMemberKey(key)) { key = ""; throw new MemberKeyCliError("The key was refused. Keys have no spaces and are at most 8192 characters.", "usage"); }
  try { await call(`${base}/${provider}`, "PUT", { apiKey: key }); }
  finally { key = ""; }
  return emit(flags, { team, provider, saved: true }, () => `Saved your ${provider} key for this team. It is never shown again.`);
}
