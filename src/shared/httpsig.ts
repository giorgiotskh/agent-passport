// HTTP Message Signatures (RFC 9421 style), modelled on Web Bot Auth.
// The agent signs every request with its own Ed25519 key; the key is bound to the passport (cnf claim),
// so a stolen passport alone is useless, and nonce + created + expiry stop replays.
import { createHash } from "node:crypto";
import { sign, verify, nonce as mkNonce } from "./crypto.ts";

const COVERED = ["@method", "@authority", "@path", "content-digest", "agent-passport"] as const;
export const SIG_MAX_AGE_S = 60;

export function contentDigest(body: string | Uint8Array): string {
  return `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
}

function signatureBase(c: Record<string, string>, params: string): string {
  return [...COVERED.map((k) => `"${k}": ${c[k] ?? ""}`), `"@signature-params": ${params}`].join("\n");
}

export type SignedHeaders = Record<string, string>;

export function signRequest(opts: {
  method: string; url: string; body?: string; passport: string; keyid: string; secretKey: string; agentId: string;
}): SignedHeaders {
  const u = new URL(opts.url);
  const digest = contentDigest(opts.body ?? "");
  const created = Math.floor(Date.now() / 1000);
  const params = `(${COVERED.map((k) => `"${k}"`).join(" ")});created=${created};expires=${created + SIG_MAX_AGE_S};nonce="${mkNonce()}";keyid="${opts.keyid}";alg="ed25519";tag="web-bot-auth"`;
  const base = signatureBase(
    { "@method": opts.method.toUpperCase(), "@authority": u.host, "@path": u.pathname, "content-digest": digest, "agent-passport": opts.passport },
    params,
  );
  return {
    "agent-passport": opts.passport,
    "signature-agent": opts.agentId,
    "content-digest": digest,
    "signature-input": `sig1=${params}`,
    signature: `sig1=:${Buffer.from(sign(base, opts.secretKey), "base64url").toString("base64")}:`,
  };
}

export type SigCheck = { ok: true; keyid: string; nonce: string; created: number } | { ok: false; error: string };

/** Verifies the request signature with the agent public key taken from the (already verified) passport. */
export function verifyRequest(opts: {
  method: string; url: string; headers: Headers; body: string; agentPublicKey: string; expectedKeyid: string;
  seenNonce: (n: string) => boolean;
}): SigCheck {
  const h = opts.headers;
  const input = h.get("signature-input");
  const sigHeader = h.get("signature");
  const passport = h.get("agent-passport");
  if (!input || !sigHeader || !passport) return { ok: false, error: "unsigned_request" };
  const params = input.replace(/^sig1=/, "");
  const created = Number(/;created=(\d+)/.exec(params)?.[1]);
  const expires = Number(/;expires=(\d+)/.exec(params)?.[1]);
  const nonce = /;nonce="([^"]+)"/.exec(params)?.[1];
  const keyid = /;keyid="([^"]+)"/.exec(params)?.[1];
  const now = Math.floor(Date.now() / 1000);
  if (!created || !expires || !nonce || !keyid) return { ok: false, error: "bad_signature_params" };
  if (keyid !== opts.expectedKeyid) return { ok: false, error: "keyid_not_bound_to_passport" };
  if (created > now + 5 || expires < now || expires - created > SIG_MAX_AGE_S) return { ok: false, error: "signature_expired" };
  const digest = contentDigest(opts.body);
  if (h.get("content-digest") !== digest) return { ok: false, error: "content_digest_mismatch" };
  const u = new URL(opts.url);
  const base = signatureBase(
    { "@method": opts.method.toUpperCase(), "@authority": u.host, "@path": u.pathname, "content-digest": digest, "agent-passport": passport },
    params,
  );
  const sig = /^sig1=:(.+):$/.exec(sigHeader)?.[1];
  if (!sig || !verify(Buffer.from(sig, "base64").toString("base64url"), base, opts.agentPublicKey))
    return { ok: false, error: "bad_request_signature" };
  if (opts.seenNonce(nonce)) return { ok: false, error: "replayed_nonce" };
  return { ok: true, keyid, nonce, created };
}

/** A fetch wrapper that signs each request: used as the MCP client transport's fetch. */
export function signedFetch(ctx: { passport: () => string; keyid: string; secretKey: string; agentId: string }) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    for (const [k, v] of Object.entries(
      signRequest({ method, url, body, passport: ctx.passport(), keyid: ctx.keyid, secretKey: ctx.secretKey, agentId: ctx.agentId }),
    ))
      headers.set(k, v);
    return fetch(url, { ...init, method, headers });
  };
}
