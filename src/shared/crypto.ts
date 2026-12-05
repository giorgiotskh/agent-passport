// Ed25519 keys, compact JWS (EdDSA), canonical JSON hashing.
// Real cryptography: @noble/ed25519 + @noble/hashes. No secrets leave the process that owns them.
import * as ed from "@noble/ed25519";
import { sha512, sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

ed.hashes.sha512 = sha512;

export const b64u = {
  enc: (b: Uint8Array | string) =>
    Buffer.from(typeof b === "string" ? Buffer.from(b, "utf8") : b).toString("base64url"),
  dec: (s: string) => new Uint8Array(Buffer.from(s, "base64url")),
  decStr: (s: string) => Buffer.from(s, "base64url").toString("utf8"),
};

export type KeyPair = { kid: string; publicKey: string; secretKey: string }; // base64url

export function newKeyPair(kidPrefix: string): KeyPair {
  const sk = ed.utils.randomSecretKey();
  const pk = ed.getPublicKey(sk);
  return { kid: `${kidPrefix}-${b64u.enc(sha256(pk)).slice(0, 12)}`, publicKey: b64u.enc(pk), secretKey: b64u.enc(sk) };
}

/** Loads a keypair from data/keys/<name>.json, creating it on first run. Keys are gitignored. */
export function loadOrCreateKey(name: string, kidPrefix = name): KeyPair {
  const file = join(process.cwd(), "data", "keys", `${name}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const kp = newKeyPair(kidPrefix);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(kp, null, 2));
  return kp;
}

export function sign(data: Uint8Array | string, secretKeyB64u: string): string {
  const msg = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return b64u.enc(ed.sign(msg, b64u.dec(secretKeyB64u)));
}

export function verify(sigB64u: string, data: Uint8Array | string, publicKeyB64u: string): boolean {
  try {
    const msg = typeof data === "string" ? new TextEncoder().encode(data) : data;
    return ed.verify(b64u.dec(sigB64u), msg, b64u.dec(publicKeyB64u));
  } catch {
    return false;
  }
}

/** Deterministic JSON (sorted keys) so hashes/signatures are stable across services. */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

export function sha256hex(data: string | Uint8Array): string {
  return Buffer.from(sha256(typeof data === "string" ? new TextEncoder().encode(data) : data)).toString("hex");
}

export const hashObject = (v: unknown) => sha256hex(canonical(v));
export const nonce = (n = 16) => randomBytes(n).toString("hex");

// ---------- JWKS / JWS ----------
export type Jwk = { kty: "OKP"; crv: "Ed25519"; x: string; kid: string; alg?: string; use?: string };
export const toJwk = (kp: { kid: string; publicKey: string }): Jwk => ({
  kty: "OKP", crv: "Ed25519", x: kp.publicKey, kid: kp.kid, alg: "EdDSA", use: "sig",
});

export function signJws(payload: object, kp: KeyPair, typ = "JWT"): string {
  const header = { alg: "EdDSA", typ, kid: kp.kid };
  const input = `${b64u.enc(JSON.stringify(header))}.${b64u.enc(JSON.stringify(payload))}`;
  return `${input}.${sign(input, kp.secretKey)}`;
}

export type JwsVerify<T> = { ok: true; payload: T; kid: string } | { ok: false; error: string };

export function verifyJws<T = Record<string, unknown>>(token: string, keys: Jwk[]): JwsVerify<T> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, error: "malformed_token" };
  let header: { alg?: string; kid?: string };
  try {
    header = JSON.parse(b64u.decStr(parts[0]));
  } catch {
    return { ok: false, error: "malformed_header" };
  }
  if (header.alg !== "EdDSA") return { ok: false, error: "unsupported_alg" };
  const key = keys.find((k) => k.kid === header.kid);
  if (!key) return { ok: false, error: "unknown_kid" };
  if (!verify(parts[2], `${parts[0]}.${parts[1]}`, key.x)) return { ok: false, error: "bad_signature" };
  try {
    return { ok: true, payload: JSON.parse(b64u.decStr(parts[1])) as T, kid: key.kid };
  } catch {
    return { ok: false, error: "malformed_payload" };
  }
}

export function decodeJwsUnsafe<T = Record<string, unknown>>(token: string): T | null {
  try {
    return JSON.parse(b64u.decStr(token.split(".")[1])) as T;
  } catch {
    return null;
  }
}
