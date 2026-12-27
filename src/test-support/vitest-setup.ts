import "./no-real-keychain";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach } from "vitest";
import { paidOnceSettings } from "../forge/paid-once";
import { setSecretBackend } from "../forge/secret-store";
import { memorySecrets } from "./memory-secrets";

// Every test starts with a fresh in-memory credential store: none can reach a real keychain.
beforeEach(() => setSecretBackend(memorySecrets().backend));

// The ids of paid requests wait in a folder of this test file, never in the real ~/.braavo.
const scratch = mkdtempSync(join(tmpdir(), "braavo-paid-"));
paidOnceSettings.dir = join(scratch, "paid-once");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
