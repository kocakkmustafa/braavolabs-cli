// Internal seam only. Never construct this from CLI input, model output or a
// checkpoint. No production authority exists yet. The service must attest the
// terminal attempt independently and atomically recheck identity, expiry and
// receipt ownership while consuming the account/run/attempt at most once across devices.
export interface CompletionAuthority {
  current(): { account: string; device: string; run: string; attempt: string };
  lookup(key: string): Promise<unknown>;
  consumeOnce(key: string, receipt: string): Promise<unknown>;
}

function valid(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function completionKey(authority: CompletionAuthority): string {
  const { account, device, run, attempt } = authority.current();
  const ids = [account, device, run, attempt];
  if (!ids.every(valid)) throw new Error("Invalid coding completion identity");
  return JSON.stringify(["coding-completion.v1", ...ids]);
}

function readReceipt(value: unknown, kind: string, key: string): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(fields).length !== 3 || fields.kind?.value !== kind || fields.key?.value !== key) return;
  const receipt: unknown = fields.receipt?.value;
  if (valid(receipt)) return receipt;
}

// Called only after durable local closure. An ambiguous response is never
// retried here. Only the authority can establish delivery across clients.
export async function notifyCompletion(authority: CompletionAuthority, key: string) {
  try {
    if (completionKey(authority) !== key) return "unknown";
    const result = await authority.lookup(key);
    const receipt = readReceipt(result, "coding.completed.v1", key);
    if (!receipt) return "unknown";
    if (completionKey(authority) !== key) return "unknown";
    const ack = await authority.consumeOnce(key, receipt);
    if (readReceipt(ack, "coding.delivered.v1", key) === receipt &&
        completionKey(authority) === key) return "delivered";
  } catch { /* Lost replies may already have spent the receipt. */ }
  return "unknown";
}
