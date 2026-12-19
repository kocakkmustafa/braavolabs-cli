import type { RevocationList } from "./skill-market";

export interface InstallTarget {
  operation: "install" | "update" | "recover";
  target: string;
  version: string;
  sha256: string;
  manifestHash: string;
}

// Only a trusted issuer may supply current policy and a separately approved
// snapshot. It must atomically recheck both and spend the id across processes.
// No issuer in this build. Never populate from CLI flags, preferences or files.
export interface InstallAuthority {
  current: unknown;
  approval: unknown;
  revocations: RevocationList;
  consume(id: string): boolean;
}

export function installAuthority(_target: InstallTarget): InstallAuthority | undefined {
  return undefined;
}
