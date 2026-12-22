// Platform dispatch keys this release trusts, by kid: raw uncompressed P-256
// point, hex "04...". Never fetched at run time (that would trust the channel
// the proof is meant to check). EMPTY: no platform dispatch key exists yet, so
// every dispatched effect is refused. Pinning one is a founder/release step.
export const DISPATCH_PINS: Readonly<Record<string, string>> = Object.freeze({});
