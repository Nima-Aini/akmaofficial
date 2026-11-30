import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { torobAudience } from "./config";

const torobKey = createPublicKey(
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAt6Mu4T0pBORY11W+QeM35UsmLO3vsf+6yKpFDEImFk0=\n-----END PUBLIC KEY-----",
);

function decode(part: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error("Invalid JWT encoding");
  const bytes = Buffer.from(part, "base64url");
  if (bytes.toString("base64url") !== part) throw new Error("Invalid JWT encoding");
  return bytes;
}

export function verifyTorobJwt(
  headers: Headers,
  key: KeyObject = torobKey,
  audience = torobAudience(),
  now = Math.floor(Date.now() / 1000),
): boolean {
  const token = headers.get("x-torob-token");
  if (!token || token.length > 4096 || headers.get("x-torob-token-version") !== "1") return false;
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || key.asymmetricKeyType !== "ed25519") return false;
    const [encodedHeader, encodedPayload, encodedSig] = parts;
    const header = JSON.parse(decode(encodedHeader).toString("utf8"));
    if (header.alg !== "EdDSA" || header.typ !== "JWT" || header.v !== 1 || header.crit !== undefined) return false;
    const signature = decode(encodedSig);
    if (signature.length !== 64 || !verify(null, Buffer.from(`${encodedHeader}.${encodedPayload}`), key, signature)) return false;
    const { exp, nbf, aud } = JSON.parse(decode(encodedPayload).toString("utf8"));
    return aud === audience && Number.isSafeInteger(exp) && Number.isSafeInteger(nbf) && nbf <= now && now < exp;
  } catch {
    return false;
  }
}
