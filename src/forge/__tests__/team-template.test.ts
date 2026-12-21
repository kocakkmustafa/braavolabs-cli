import { afterEach, expect, it, vi } from "vitest";
import { templateRequest, transferTemplate } from "../team-template";

const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "test", refreshToken: "unused" };
const publish = [
  "save-or-replace-private",
  "team-book",
  "tenant",
  "company",
  "1.0.0",
  "Book",
  "Team",
  "Safe",
  "--confirm",
];
const install = ["install", "team-book", "tenant", "--confirm"];
afterEach(() => {
  vi.unstubAllGlobals();
});

function transport(status: number, body: unknown, role = "OWNER", tenant = "tenant") {
  const send = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("manual");
    if (url === cfg.apiUrl + "/users/me") return Response.json({ role, tenant: { id: tenant } });
    return Response.json(body, { status });
  });
  vi.stubGlobal("fetch", send);
  return send;
}

it("sends only private free source metadata and installs a draft by slug", async () => {
  const first = transport(200, {
    id: "t",
    slug: "team-book",
    version: "1.0.0",
    isApproved: true,
    pendingReview: false,
  });
  await transferTemplate(cfg, templateRequest(publish)!);
  expect(first.mock.calls[1]).toMatchObject([cfg.apiUrl + "/marketplace/templates/publish", { method: "POST" }]);
  expect(JSON.parse(String(first.mock.calls[1]![1].body))).toEqual({
    sourceCompanyId: "company",
    name: "Book",
    description: "Safe",
    version: "1.0.0",
    slug: "team-book",
    vendor: "Team",
    visibility: "PRIVATE",
    pricing: "FREE",
  });
  const second = transport(201, {
    slug: "book-new",
    companyId: "new",
    setupRequired: { prompts: true, reviewBindings: true },
  });
  expect(await transferTemplate(cfg, templateRequest(install)!)).toMatchObject({ companyId: "new", status: "DRAFT" });
  expect(second.mock.calls[1]).toMatchObject([
    cfg.apiUrl + "/marketplace/templates/team-book/install",
    { method: "POST", body: "{}" },
  ]);
});

it("rejects malformed or unconfirmed requests", () => {
  for (const args of [
    publish.slice(0, -1),
    ...["--confirm", "--dry-run"].map((v) => [...publish.slice(0, -2), v, "--confirm"]),
    [...install, "--confirm"],
    install.map((v) => (v === "team-book" ? "../team" : v)),
    publish.map((v) => (v === "1.0.0" ? "2" : v)),
  ])
    expect(templateRequest(args)).toBeUndefined();
});

it.each([
  ["MEMBER", "tenant"],
  ["ADMIN", "other"],
])("blocks wrong authority before POST (%s)", async (role, tenant) => {
  const send = transport(200, {}, role, tenant);
  await expect(transferTemplate(cfg, templateRequest(install)!)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([400, 401, 201])("does not retry rejected or invalid receipts (%i)", async (status) => {
  const send = transport(status, { companyId: "new", setupRequired: { prompts: true, reviewBindings: true } });
  await expect(transferTemplate(cfg, templateRequest(install)!)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
});
