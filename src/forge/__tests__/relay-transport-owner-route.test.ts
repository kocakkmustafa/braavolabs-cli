import { expect, it, vi } from "vitest";
import { createRelayTransport } from "../relay-transport";

// DGR-04: with owner pairing requested, an approval request reaches only the owner mirror. No live mirror means refusal,
// never the account-wide relay (which any signed-in phone can read).
const cfg = { apiUrl: "https://braavolabs.com/api/v1", token: "token", refreshToken: "refresh" };
const approval = { type: "approval-request", actionId: "ap_1", kind: "fetch", dialogText: "Fetch" } as const;

it("refuses a non-review approval request when owner pairing is on but no mirror is open", async () => {
  const fetchImpl = vi.fn(async () => Response.json({}, { status: 202 }));
  const transport = createRelayTransport({ cfg, fetchImpl, owner: { enrolled: () => undefined } });
  await expect(transport.postEvent("relay", approval)).rejects.toThrow("Owner mirror unavailable");
  await expect(transport.postEvent("relay", { ...approval, actionId: "ap_2" })).rejects.toThrow(
    "Owner mirror unavailable",
  );
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("still sends ordinary events and the computer-only command review on the normal relay", async () => {
  const fetchImpl = vi.fn(async () => Response.json({}, { status: 202 }));
  const transport = createRelayTransport({ cfg, fetchImpl, owner: { enrolled: () => undefined } });
  await transport.postEvent("relay", { type: "status", state: "running" });
  await transport.postEvent("relay", {
    type: "approval-request",
    actionId: "review_ap_0123abcd",
    kind: "command-review.v1",
    dialogText: "Review on computer only: ap_0123abcd",
    commandRisks: ["unknown"],
  });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it("without owner pairing the ordinary relay mirror is unchanged", async () => {
  const fetchImpl = vi.fn(async () => Response.json({}, { status: 202 }));
  const transport = createRelayTransport({ cfg, fetchImpl });
  await transport.postEvent("relay", approval);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
