// MOB-04: where a running job is worked on, in the server's words. Never a guess.
import { t } from "./locale";

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/** The end of a list row. Empty for "unknown", an old server, any other value and a job that does not run. */
export function rowPlace(run: unknown): string {
  if (!record(run) || run.status !== "RUNNING") return "";
  if (run.executionHost === "server") return `  ${t("on the server")}`;
  return run.executionHost === "computer" ? `  ${t("on your computer")}` : "";
}

/**
 * One run (GET /runs/:id). "computer" needs the server's live assignment for exactly the running step beside
 * it, the same proof as in the phone and desktop apps (computerLocation.ts). Which computer is not said.
 */
export function runHost(id: string, run: unknown): "server" | "computer" | "unknown" {
  if (!record(run) || run.status !== "RUNNING" || (run.id !== undefined && run.id !== id)) return "unknown";
  if (run.executionHost === "server") return "server";
  const { executionAssignment: a, workSessionUsage: s, steps } = run;
  if (run.executionHost !== "computer" || run.id !== id || !record(a) || !record(s) ||
      s.version !== "work-session-usage.v1" || s.operation !== "replace" || s.closed !== false ||
      typeof s.sessionId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s.sessionId) || s.sessionId !== a.sessionId ||
      typeof a.revision !== "number" || !Number.isSafeInteger(a.revision) || a.revision < 1 || s.revision !== a.revision || a.runId !== id ||
      !Array.isArray(s.jobs) || s.jobs.filter(j => record(j) && j.runId === id).length !== 1 ||
      typeof a.computer !== "string" || !/^[a-f0-9]{12}$/.test(a.computer) ||
      typeof a.ttlMs !== "number" || !Number.isInteger(a.ttlMs) || a.ttlMs <= 0 || a.ttlMs > 15_000 || !Array.isArray(steps)) return "unknown";
  const active = steps.filter(step => record(step) && step.status === "RUNNING") as Record<string, unknown>[];
  const step = active[0];
  return active.length === 1 && !!step.id && step.id === a.stepId && typeof a.startedAt === "string" && step.startedAt === a.startedAt &&
    Number.isFinite(Date.parse(a.startedAt)) ? "computer" : "unknown";
}
