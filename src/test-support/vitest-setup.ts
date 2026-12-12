import "./no-real-keychain";
import { beforeEach } from "vitest";
import { setSecretBackend } from "../forge/secret-store";
import { memorySecrets } from "./memory-secrets";

// Every test starts with a fresh in-memory credential store: none can reach a real keychain.
beforeEach(() => setSecretBackend(memorySecrets().backend));
