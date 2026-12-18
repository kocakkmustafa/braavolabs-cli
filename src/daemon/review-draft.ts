import { createHash, randomUUID } from "node:crypto";

export type DraftKind = "PLAN" | "SPEC";
type Draft = Readonly<{ kind: DraftKind; sessionId: string; revision: string; digest: string }>;

// Process-local only. No wire format, stored content or decision capability.
// Starting a replacement invalidates even a still-running generation.
export class DraftSlot {
  constructor(private readonly reserve?: (kind: DraftKind) => string) {}
  private generation?: symbol;
  private draft?: Draft;
  private signal?: AbortSignal;

  current(): Draft | undefined {
    return this.signal?.aborted ? undefined : this.draft;
  }

  begin(kind: DraftKind, sessionId: string, signal?: AbortSignal) {
    const token = this.generation = Symbol();
    this.draft = undefined;
    this.signal = signal;
    if ((kind !== "PLAN" && kind !== "SPEC") || !sessionId.trim()) throw new Error("Invalid review draft");
    const revision = this.reserve?.(kind) ?? randomUUID();
    return (text: string) => {
      if (token !== this.generation || signal?.aborted || this.draft || !text.trim()) return;
      this.draft = Object.freeze({ kind, sessionId, revision,
        digest: createHash("sha256").update(text, "utf8").digest("hex") });
    };
  }
}
