import { setSecretBackend } from "../forge/secret-store";
import { memorySecrets } from "./memory-secrets";

// Import this first in any test file that touches config/keys: the real
// @napi-rs/keyring can then never load, whatever else the file does.
process.env.BRAAVO_NO_KEYCHAIN = "1";
setSecretBackend(memorySecrets().backend);
