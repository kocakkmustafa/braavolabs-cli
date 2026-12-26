import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { t } from "./locale";
import { neverArrived, refuses } from "./request-words";
import { approvalMatches, offerValue, parseCostQuote, renderOffer, runCostConsentEnabled } from "./run-cost-consent";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const instant = z.number().int().positive();
const binding = z.strictObject({ deviceId: identifier, keyId: identifier });
const review = binding.extend({ intentId: digest, fingerprint: digest, expiresAtMs: instant });
const issue = z.strictObject({
  qrText: z.string().regex(/^BRAAVO-PAIR\|1\|[a-f0-9]{64}$/),
  link: z.string().regex(/^braavolabs:\/\/pair\/v1#[a-f0-9]{64}$/), expiresAtMs: instant,
});
type Device = z.infer<typeof binding>;
type Operation = "issue" | "delegation/review" | "delegation/decide" | "delegation/status" | "list" | "revoke";
export type PairingInput = (signal: AbortSignal, screen: string) => Promise<string>;

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error("Pairing unavailable");
}

// Every string in these responses is an ASCII identifier, QR, link or literal.
// Reject escaped keys and duplicates before exposing any field to the terminal.
async function read(response: Response, url: string, status = 200): Promise<unknown> {
  if (response.status !== status || response.redirected || (response.url && response.url !== url) ||
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Pairing unavailable");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const bytes of response.body) {
    requireMatch((size += bytes.length) <= 65536);
    chunks.push(Buffer.from(bytes));
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  requireMatch(!text.includes("\\"));
  const value = JSON.parse(text);
  const keys = /"[^"]*"\s*:/g;
  requireMatch(text.match(keys)?.length === JSON.stringify(value).match(keys)?.length);
  return value;
}

export async function enrollOwner(options: {
  base: string;
  relaySessionId: string;
  signal: AbortSignal;
  current: () => boolean;
  post: (path: string, body: string) => Promise<Response>;
  input: PairingInput;
  password: (signal: AbortSignal) => Promise<string>;
  /** Told after a yes to a review whose outcome no screen can show any more. */
  tell?: (text: string) => void;
}) {
  const { base, current, signal, post, input } = options;
  const check = (until = Infinity) => requireMatch(current() && Date.now() < until);
  async function call(operation: Operation, payload: object, until?: number) {
    const path = "/device-pairing/v1/" + operation;
    check(until);
    const result = await read(await post(path, JSON.stringify(payload)), base + path);
    check(until);
    return result;
  }
  async function ask(message: string, until?: number) {
    check(until);
    const abort = until === undefined ? signal : AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, until - Date.now()))]);
    const reply = await input(abort, message);
    abort.throwIfAborted();
    check(until);
    return reply;
  }
  const revokeAsk = () => "\n" + t("{0} unlinks this phone, {1} keeps it.", "REVOKE", "CANCEL") + "\nREVOKE / CANCEL";
  const label = (d: Device) => JSON.stringify({ deviceId: d.deviceId, keyId: d.keyId });
  async function revoke(device: Device) {
    const response = binding.parse(await call("revoke", { deviceId: device.deviceId, keyId: device.keyId, confirmed: true }));
    requireMatch(label(response) === label(device));
  }
  const action = await ask(t("{0} shows a code, {1} shows a link, {2} shows the linked phones, {3} ends.", "PAIR", "LINK", "LIST", "CANCEL") + "\nPAIR / LINK / LIST / CANCEL");
  if (action === "LIST") {
    // An inventory entry cannot authorize a mirror.
    const { devices } = z.strictObject({ devices: binding.array().max(100) }).parse(await call("list", {}));
    requireMatch(new Set(devices.map(label)).size === devices.length);
    const selection = await ask([...devices.map((d, i) => (i + 1) + " " + label(d)), t("{0} and the number unlinks that phone, {1} ends.", "REVOKE", "CANCEL"), "REVOKE <#> / CANCEL"].join("\n"));
    if (selection === "CANCEL") return;
    const n = /^REVOKE ([1-9][0-9]{0,2})$/.exec(selection);
    requireMatch(n);
    const device = devices[Number(n[1]) - 1];
    requireMatch(device && await ask(label(device) + revokeAsk()) === "REVOKE");
    await revoke(device);
    return;
  }
  requireMatch(action === "PAIR" || action === "LINK");
  const qr = issue.parse(await call("issue", {}));
  const expiry = qr.expiresAtMs;
  requireMatch(qr.link === "braavolabs://pair/v1#" + qr.qrText.slice(-64) && expiry <= Date.now() + 120_000);
  const challengeHash = createHash("sha256").update(qr.qrText, "ascii").digest("hex");
  // readOwner clears its alternate TTY screen on answer, abort and timeout.
  // Only the explicit LINK command may present the verified one-time URI.
  requireMatch(await ask(t("Enter this code on your phone, then type REVIEW.") + "\n" +
    (action === "LINK" ? qr.link : qr.qrText), expiry) === "REVIEW");
  const row = review.parse(await call("delegation/review", { challengeHash }, expiry));
  requireMatch(row.expiresAtMs === expiry);
  const { intentId, fingerprint } = row;
  // No local fingerprint is displayed until the user supplies the independent value.
  const typed = await ask(label(row) + "\n" + t("Enter the SHA-256 fingerprint shown on your phone."), expiry);
  requireMatch(typed === fingerprint);
  const decision = await ask(label(row) + "\nSHA-256 " + fingerprint + "\n" + t("{0} links this phone, {1} refuses it, {2} ends.", "APPROVE", "DENY", "CANCEL") + "\nAPPROVE / DENY / CANCEL", expiry);
  requireMatch(decision === "APPROVE" || decision === "DENY");
  const password = await options.password(AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, expiry - Date.now()))]));
  requireMatch(password && Buffer.byteLength(password) <= 72);
  const outcome = await call("delegation/decide", { intentId, decision, fingerprint, password }, expiry);
  if (decision === "DENY") {
    z.strictObject({ decision: z.literal("DENY") }).parse(outcome);
    return;
  }
  const { validUntil } = z.strictObject({ decision: z.literal("APPROVE"), validUntil: instant }).parse(outcome);
  requireMatch(validUntil <= Math.min(expiry, Date.now() + 60_000));
  check(validUntil);
  requireMatch(await ask(t("Finish enrollment on your phone, then type CHECK.")) === "CHECK");

  // validUntil bounds phone enrollment. Only status proves both original sessions.
  const verify = async (deadline?: number) => {
    const live = review.parse(await call("delegation/status", { intentId, challengeHash }, deadline));
    requireMatch(live.intentId === intentId && live.fingerprint === fingerprint && label(live) === label(row));
    requireMatch(live.expiresAtMs > Date.now() && live.expiresAtMs <= Date.now() + 300_000);
    if (deadline !== undefined) requireMatch(live.expiresAtMs === deadline);
    return live.expiresAtMs;
  };
  const deadline = await verify();
  // Read only: no quota unit, no run. A missing or malformed quote ends the session.
  async function readOffer(pipeline: string) {
    const path = "/pipelines/" + pipeline + "/cost-quote";
    check(deadline);
    const body = await read(await post(path, "{}"), base + path);
    check(deadline);
    const { consentRequired } = z.object({ consentRequired: z.boolean() }).parse(body);
    return { consentRequired, quote: parseCostQuote(body) };
  }
  let attempted = false;
  async function requestReview(pipeline: string) {
    if (attempted) return;
    attempted = true;
    const confirmation = label(row) + "\n" + t("Pipeline {0}", pipeline) + "\n" +
      t("Review a snapshot only. Uses one run quota unit. No execution.");
    const offer = runCostConsentEnabled() ? await readOffer(pipeline) : undefined;
    if (offer) {
      // MAL-02: the exact limit takes the place of SEND.
      const typed = await ask([confirmation, ...renderOffer(offer.quote, pipeline),
        t("Type {0} to approve exactly this limit and send the review. Anything else cancels.", offerValue(offer.quote))].join("\n"), deadline);
      if (!approvalMatches(offer.quote, typed)) return;
    } else if (await ask(confirmation + "\n" + t("{0} asks for the review, {1} does not.", "SEND", "CANCEL") + "\nSEND / CANCEL", deadline) !== "SEND") return;
    // From this yes on the person hears what became of it. Only a certain no is called one.
    let requested: boolean | undefined = false;
    let done = "";
    try {
      await verify(deadline);
      check(deadline);
      // The pair lives at most 5 minutes, no longer than an offer, so check() above covers the offer's own end.
      // A server that does not ask for consent refuses the extra key.
      const costConsent = offer?.consentRequired
        ? { quoteId: offer.quote.quoteId, upperBoundUsd: offer.quote.upperBoundUsd } : undefined;
      const path = "/pipelines/" + pipeline + "/paired-review";
      const pairedStep = { surface: "cli", relaySessionId: options.relaySessionId, requestId: randomUUID(),
        deviceId: row.deviceId, keyId: row.keyId, challengeHash };
      // Ambiguous delivery consumes this attempt. Never fall back to /run.
      requested = undefined;
      const response = await post(path, JSON.stringify({ pairedStep, ...(costConsent ? { costConsent } : {}) }))
        .catch(error => { if (neverArrived(error)) requested = false; throw error; });
      // The server also answers 409 when something failed after the review was written, so that one stays unknown.
      if (response.status !== 409 && refuses(response.status)) requested = false;
      const receipt = z.strictObject({
        reviewOnly: z.literal(true),
        approvalId: z.string().regex(/^p16_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
        runId: z.string().regex(/^pr16_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
      }).parse(await read(response, base + path, 201));
      requested = true;
      done = t("Review requested only.") + " " + receipt.runId + " " + receipt.approvalId;
      await verify(deadline);
      return done;
    } catch (error) {
      options.tell?.(requested ? done : requested === false ? t("The review was not requested.")
        : t("It is not known whether the review was requested. Look at the list of runs before you ask again: {0}", "braavo runs"));
      throw error;
    }
  }
  return {
    deadline,
    /** The proven phone, as every owner request must name it. */
    phone: { deviceId: row.deviceId, keyId: row.keyId, challengeHash },
    verify: () => verify(deadline),
    async manage(disarm: () => void) {
      let choice = await ask(label(row) + "\n" + t("{0} and a pipeline ID asks for a review.", "REVIEW") + "\n" + t("Pair verified. Type REVOKE to unlink or STOP to end this session."), deadline);
      const pipeline = /^REVIEW ([A-Za-z0-9_-]{1,200})$/.exec(choice);
      if (pipeline) {
        const message = await requestReview(pipeline[1]);
        choice = await ask((message ?? t("Cancelled. The review was not requested.")) + "\n" + label(row) + "\n" +
          t("{0} unlinks this phone, {1} ends this session.", "REVOKE", "STOP") + "\nREVOKE / STOP", deadline);
      }
      disarm();
      if (choice !== "REVOKE") return;
      requireMatch(await ask(label(row) + revokeAsk(), deadline) === "REVOKE");
      await revoke(row);
    },
  };
}
