import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, verify,
} from "node:crypto";
import { toB64u, type SealedCrypto } from "./relay-sealed-core";

/** The primitives of relay-sealed-core.ts from node:crypto. */
export const nodeSealedCrypto: SealedCrypto = {
  random: length => randomBytes(length),
  agreement() {
    const { privateKey, publicKey } = generateKeyPairSync("x25519");
    return {
      publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url"),
      // OpenSSL refuses a public key that would give an all-zero secret.
      shared: theirs => diffieHellman({
        privateKey, publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: toB64u(theirs) }, format: "jwk" }),
      }),
    };
  },
  hkdfSha256: (input, salt, info) => new Uint8Array(hkdfSync("sha256", input, salt, info, 32)),
  hmacSha256: (mac, data) => createHmac("sha256", mac).update(data).digest(),
  sha256: data => createHash("sha256").update(data).digest(),
  gcmSeal(aes, nonce, plain, aad) {
    const c = createCipheriv("aes-256-gcm", aes, nonce);
    c.setAAD(aad);
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  },
  gcmOpen(aes, nonce, sealed, aad) {
    if (sealed.length < 16) throw new Error("too short");
    const d = createDecipheriv("aes-256-gcm", aes, nonce, { authTagLength: 16 });
    d.setAAD(aad);
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
  },
  verify(publicKeyHex, signature, message) {
    try {
      const raw = Buffer.from(publicKeyHex, "hex");
      const point = { kty: "EC", crv: "P-256", x: toB64u(raw.subarray(1, 33)), y: toB64u(raw.subarray(33)) };
      return verify("sha256", message, { key: createPublicKey({ key: point, format: "jwk" }), dsaEncoding: "ieee-p1363" }, signature);
    } catch { return false; }
  },
  encode: text => new TextEncoder().encode(text),
  decode: bytes => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
};
