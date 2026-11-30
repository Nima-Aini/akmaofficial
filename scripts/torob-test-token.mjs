import { generateKeyPairSync, sign } from "node:crypto";

export function torobTestToken({
  claims, protectedHeader, headerVersion = "1", signer,
} = {}) {
  const key = generateKeyPairSync("ed25519");
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwtHeader = encode({ alg: "EdDSA", typ: "JWT", v: 1, ...protectedHeader });
  const payload = encode({ aud: "akmaofficial.ir", exp: now + 120, nbf: now - 30, ...claims });
  const message = `${jwtHeader}.${payload}`;
  const signature = sign(null, Buffer.from(message), (signer ?? key).privateKey).toString("base64url");
  return {
    key: key.publicKey,
    headers: new Headers({ "x-torob-token": `${message}.${signature}`, "x-torob-token-version": headerVersion }),
  };
}
