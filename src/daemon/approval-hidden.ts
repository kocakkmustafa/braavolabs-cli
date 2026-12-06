// BRA-339 (skeleton for the red tests: the real rule follows in the next commit).
import type { ApprovalInfo } from "./workers";

export const WHAT_LIMIT = 600;
export const LINE_LIMIT = 4000;
export const MARKER_RESERVE = 80;
export const SERVER_REDACT_MIRROR: readonly RegExp[] = [];
export interface Hidden { hidden: boolean; n: number | null }

export function hiddenOfText(_text: string, _cut = 0, _upstreamCut = false, _server: readonly RegExp[] = SERVER_REDACT_MIRROR): Hidden { return { hidden: false, n: 0 }; }
export function hiddenOf(_info: ApprovalInfo): Hidden { return { hidden: false, n: 0 }; }
export function markerText(_n: number | null): string { return ""; }
export function withMarker(line: string, _h: Hidden): string { return line; }
