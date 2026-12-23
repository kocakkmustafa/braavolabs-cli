import type { CheckedRun, Unproven } from "../daemon/code-accounts";
import type { RunAccount, RunAccountComparison } from "../daemon/run-accounting";
import { numberText, t } from "./locale";

/** EK2-08: what `braavo code --compare-runs` says about task, models and cost. */
const REASONS: Record<Unproven, string> = {
  "no-record": "this computer has no usage record of the run.",
  "not-finished": "the run did not finish, or a call was not recorded.",
  "no-calls": "the run made no charged call.",
  "local-model": "it used a local model, and local calls are never reported.",
  "not-reported": "not every call has been reported. Sign in, choose a company with braavo use, and compare again.",
  "signed-out": "sign in with the account that reported the run.",
  unreadable: "the record or the platform's stored reports could not be read.",
  mismatch: "the record differs from the platform's stored reports.",
};

/** Micro-USD, to the last digit. */
const money = (micros: string | null) => micros === null ? t("unknown")
  : numberText(Number(micros) / 1e6, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 });

export function accountLines(accounting: RunAccountComparison, left: CheckedRun, right: CheckedRun): string[] {
  const side = (name: string, account: RunAccount | null, checked: CheckedRun) => [
    ...(account ? [t("{0} · calls {1} · cost {2} · models {3}", name, account.calls, money(account.costMicroUsd),
      account.models.map(m => `${m.provider}/${m.model}`).join(", ") || "-")] : []),
    ...(checked.unbilledCalls ? [t("{0} · calls that were not charged, not counted above: {1}", name, checked.unbilledCalls)] : []),
  ];
  const lines = [...side("A", accounting.left, left), ...side("B", accounting.right, right)];
  if (accounting.sameTask !== null) lines.push(accounting.sameTask ? t("Task: the same in both runs.") : t("Task: different in the two runs."));
  if (accounting.sameModels !== null) lines.push(accounting.sameModels ? t("Models: the same in both runs.") : t("Models: different in the two runs."));
  // Across different tasks a difference says nothing, so none is shown.
  if (accounting.sameTask) lines.push(t("Cost difference (B minus A): {0}", money(accounting.costDeltaMicroUsd)));
  if (accounting.source === "platform") {
    lines.push(t("Task, models and cost match the usage reports stored on the platform. The file counts cover checkpointed text only."));
    return lines;
  }
  lines.push(t("Checkpointed text only. Task identity, model and cost are unverified."));
  for (const [name, account, checked] of [["A", accounting.left, left], ["B", accounting.right, right]] as const) {
    const reason = checked.reason ?? (account ? null : "unreadable");
    if (reason) lines.push(t("{0} is not verified: {1}", name, t(REASONS[reason])));
  }
  return lines;
}
