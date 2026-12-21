import { apiFetch, captureSession, isCurrentSession } from "./client";
import { type Config, isConfigOwnerCurrent } from "./config";

const opaque = (id: unknown): id is string => typeof id === "string" && /^wh_[0-9a-f]{16}_[0-9a-f]{16}$/.test(id);

export function webhookSession(cfg: Config, signal?: AbortSignal) {
  const owner = captureSession(cfg);
  const base = "/external-connections";
  async function request(path: string, method = "GET", body?: unknown) {
    if (!isConfigOwnerCurrent(cfg) || !isCurrentSession(cfg, owner) || signal?.aborted)
      throw new Error("Session changed");
    try {
      return await apiFetch(path, { cfg, signal, method, body });
    } catch {
      // Neither server errors nor transport exceptions are safe to render.
      throw new Error("Webhook request failed. Check state before retrying.");
    }
  }
  async function connections(): Promise<{ id: string; platform: string }[]> {
    const me = await request("/users/me");
    if (me?.role !== "OWNER" && me?.role !== "ADMIN") throw new Error("Administrator required");
    const rows = await request(base);
    return rows
      .filter(
        (c: any) =>
          c?.enabled === true &&
          (c.platform === "GENERIC" || c.platform === "ZAPIER") &&
          typeof c.id === "string" &&
          /^[a-zA-Z0-9_-]{1,128}$/.test(c.id),
      )
      .map(({ id, platform }: any) => ({ id, platform }));
  }
  async function authorized(id: string) {
    if (!(await connections()).some((c) => c.id === id)) throw new Error("Unavailable connection");
    return base + "/" + id;
  }
  async function target(id: string): Promise<string | null> {
    const rows = await request((await authorized(id)) + "/workflows");
    if (Array.isArray(rows) && !rows.length) return null;
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.active !== true || !opaque(rows[0].id))
      throw new Error("Invalid webhook target");
    return rows[0].id;
  }
  async function bind(id: string, webhookUrl: string | null): Promise<string | null> {
    if (webhookUrl !== null && (!/^https:\/\/\S+$/i.test(webhookUrl) || webhookUrl.length > 2000))
      throw new Error("Expected HTTPS webhook");
    const result = await request((await authorized(id)) + "/webhook", "PUT", { webhookUrl });
    if (result?.connectionId !== id || !(webhookUrl === null ? result.targetId === null : opaque(result.targetId)))
      throw new Error("Check webhook registration");
    return result.targetId;
  }
  async function trigger(id: string, targetId: string) {
    if (!opaque(targetId) || (await target(id)) !== targetId) throw new Error("Refresh webhook target");
    const result = await request(base + "/" + id + "/control", "POST", { type: "TRIGGER", targetId });
    if (result?.ok !== true) throw new Error("Check webhook execution");
  }
  return { connections, target, bind, trigger };
}

import { emit, type Flags, requireConfirmation } from "./output";

async function readWebhook() {
  if (process.stdin.isTTY) throw new Error("Supply the webhook via redirected stdin");
  let value = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    value += chunk;
    if (value.length > 2002) throw new Error("Webhook too long");
  }
  return value.trim();
}

export async function runWebhook(cfg: Config, args: string[], flags: Flags) {
  const [op, id, selected] = args;
  const api = webhookSession(cfg);
  if (op === "list" && args.length === 1) {
    const rows = await api.connections();
    return emit(flags, rows, () => rows.map((c) => c.platform + " " + c.id).join("\n") || "No webhook connections");
  }
  if (
    !id ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(id) ||
    args.length !== (op === "trigger" ? 3 : 2) ||
    !["target", "register", "revoke", "trigger"].includes(op) ||
    (op === "trigger" && !opaque(selected))
  ) {
    throw new Error(
      "Use connect webhook list | target <id> | register <id> --yes < file | revoke <id> --yes | trigger <id> <targetId> --yes",
    );
  }
  if (op !== "target") requireConfirmation(flags, op + " webhook " + id + (selected ? " " + selected : ""));
  if (op === "trigger") {
    await api.trigger(id, selected);
    return emit(flags, { connectionId: id, targetId: selected, ok: true }, () => "Webhook triggered");
  }
  const targetId =
    op === "target" ? await api.target(id) : await api.bind(id, op === "register" ? await readWebhook() : null);
  return emit(flags, { connectionId: id, targetId }, () => id + " " + (targetId ?? "No webhook registered"));
}
