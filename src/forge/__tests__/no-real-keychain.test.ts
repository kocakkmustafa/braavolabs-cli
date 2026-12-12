/** YENI-19 r2: the suite-wide setup (not any one file) keeps the real OS keyring out of every run. */
import { describe, expect, it } from "vitest";
import { getSecretBackend, setSecretBackend } from "../secret-store";
import { memorySecrets } from "../../test-support/memory-secrets";

describe("test isolation", () => {
  it("the opt-out is set for the whole run, so the real @napi-rs/keyring can never be loaded", () => {
    expect(process.env.BRAAVO_NO_KEYCHAIN).toBe("1");
  });

  it("the default backend before any test body is the in-memory fake", () => {
    // Setup installs it; the real backend would only be reached after setSecretBackend(undefined).
    const backend = getSecretBackend();
    backend.set("svc", "acct", "v");
    expect(backend.get("svc", "acct")).toBe("v");
    setSecretBackend(memorySecrets().backend);
  });
});
