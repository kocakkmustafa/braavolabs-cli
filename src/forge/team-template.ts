import { apiFetch } from "./client";
import { type Config, isConfigOwnerCurrent } from "./config";

const id = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_:-]{1,200}$/.test(s);
const label = (s: string, max: number) =>
  s && s.length <= max && s.trim() === s && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);

export function templateRequest(args: string[]) {
  const [action, slug, tenant, ...rest] = args;
  if (args.slice(0, -1).some((value) => value.startsWith("--"))) return;
  if (
    !id(tenant) ||
    !slug ||
    slug === "my-installs" ||
    !/^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/.test(slug) ||
    rest.pop() !== "--confirm"
  )
    return;
  if (action === "install" && !rest.length) return { action, slug, tenant } as const;
  const [sourceCompanyId, version, name, vendor, description] = rest;
  if (
    action === "save-or-replace-private" &&
    rest.length === 5 &&
    id(sourceCompanyId) &&
    version &&
    version.length <= 48 &&
    /^\d+\.\d+\.\d+$/.test(version) &&
    name &&
    vendor &&
    description &&
    label(name, 120) &&
    label(vendor, 120) &&
    label(description, 4000)
  ) {
    return {
      action,
      slug,
      tenant,
      body: { slug, sourceCompanyId, version, name, vendor, description, visibility: "PRIVATE", pricing: "FREE" },
    } as const;
  }
}

export async function transferTemplate(cfg: Config, request: NonNullable<ReturnType<typeof templateRequest>>) {
  const root = "/marketplace/templates";
  const { tenant, slug } = request;
  // Never replay a mutation under refreshed credentials.
  const session = { apiUrl: cfg.apiUrl, token: cfg.token, allowCustomHost: cfg.allowCustomHost };
  if (!session.token) throw Error();
  const actor = await apiFetch("/users/me", { cfg: session });
  if (!isConfigOwnerCurrent(cfg) || actor?.tenant?.id !== tenant || (actor.role !== "OWNER" && actor.role !== "ADMIN"))
    throw Error();
  const publish = request.action === "save-or-replace-private";
  const reply = await apiFetch(publish ? root + "/publish" : root + "/" + slug + "/install", {
    cfg: session,
    method: "POST",
    raw: true,
    body: publish ? request.body : {},
  });
  const data = reply.body;
  if (
    publish &&
    reply.status === 200 &&
    id(data?.id) &&
    data.slug === slug &&
    data.version === request.body.version &&
    data.isApproved === true &&
    data.pendingReview === false
  )
    return { slug, version: request.body.version, visibility: "PRIVATE" };
  if (
    !publish &&
    reply.status === 201 &&
    id(data?.companyId) &&
    typeof data.slug === "string" &&
    label(data.slug, 256) &&
    data.setupRequired?.reviewBindings === true &&
    typeof data.setupRequired.prompts === "boolean"
  )
    return {
      slug,
      companyId: data.companyId,
      status: "DRAFT",
      setupRequired: {
        prompts: data.setupRequired.prompts,
        reviewBindings: true,
      },
    };
  throw Error();
}
