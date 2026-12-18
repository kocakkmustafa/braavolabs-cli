import { isProtectedPath } from "./protected-paths";
import { rootIdentity, textDigest } from "./turn-rewind";

type Restore = { path: string; current: string | null; before: string | null };

export class RestoreReview extends Error {
  constructor(readonly fingerprint: string, readonly paths: Restore[]) {
    super("Protected restore needs a fresh terminal decision.");
  }
}

// A reply is scoped to this invocation and the entire preflight, including
// unprotected files in mixed sessions. Never persist or take it from flags.
export function reviewRestore(root: string, revision: string, changes: Restore[], reply?: string) {
  const protectedChanges = changes.filter(c => c.current !== c.before && isProtectedPath(c.path));
  if (!protectedChanges.length && reply === undefined) return;
  const fingerprint = textDigest(JSON.stringify([root, rootIdentity(root), revision, changes]));
  if (reply === undefined) throw new RestoreReview(fingerprint, protectedChanges);
  if (reply !== fingerprint) throw new Error("Restore changed during review.");
}
