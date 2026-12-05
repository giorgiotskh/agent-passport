// @agent-passport/verifier — let verified AI agents in, keep unknown bots out.
// Verifies (1) an Agent Passport (EdDSA JWT from a trusted issuer: signature, expiry, revocation, merchant scope)
// and (2) an HTTP Message Signature (RFC 9421 style, Web Bot Auth tag) made with the key bound in the passport,
// with freshness and nonce-replay checks. Framework-agnostic core (Web Request), plus Hono and Express adapters.
// Dependencies: @noble/ed25519, @noble/hashes. Verification needs only public keys (JWKS).
import * as ed from "@noble/ed25519";
import { sha512 } from "@noble/hashes/sha2.js";
import { createHash } from "node:crypto";

ed.hashes.sha512 = sha512;

export type Jwk = { kty: "OKP"; crv: "Ed25519"; x: string; kid: string; alg?: string; use?: string };
export type PassportClaims = {
  iss: string; sub: string; principal: string; mandate_id: string; cnf: { kid: string; x: string };
  scope: { merchants: string[]; [k: string]: unknown }; iat: number; exp: number; jti: string; [k: string]: unknown;
};
export type GuardResult = { ok: true; claims: PassportClaims; passport: string } | { ok: false; status: 401 | 403; error: string; agent?: string };
export type GuardOptions = {
  /** trusted passport issuers and how to get their public keys */
  issuers: { iss: string; jwks: () => Promise<Jwk[]> }[];
  /** return true if the passport id (jti) is revoked; should fail closed */
  isRevoked: (jti: string) => Promise<boolean>;
  /** your merchant id; must be in the passport's scope.merchants */
  audience?: string;
  /** max signature age in seconds (default 60) */
  maxAgeS?: number;
  onReject?: (r: Extract<GuardResult, { ok: false }>) => void | Promise<void>;
};

export const COVERED = ["@method", "@authority", "@path", "content-digest", "agent-passport"] as const;
const b64uDec = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

export function verifyEd25519(sigB64u: string, data: string, publicKeyB64u: string): boolean {
  try {
    return ed.verify(b64uDec(sigB64u), new TextEncoder().encode(data), b64uDec(publicKeyB64u));
  } catch {
    return false;
  }
}

export function verifyJws<T>(token: string, keys: Jwk[]): { ok: true; payload: T } | { ok: false; error: string } {
  const p = token.split(".");
  if (p.length !== 3) return { ok: false, error: "malformed_token" };
  let h: { alg?: string; kid?: string };
  try { h = JSON.parse(Buffer.from(p[0], "base64url").toString("utf8")); } catch { return { ok: false, error: "malformed_header" }; }
  if (h.alg !== "EdDSA") return { ok: false, error: "unsupported_alg" };
  const k = keys.find((x) => x.kid === h.kid);
  if (!k) return { ok: false, error: "unknown_kid" };
  if (!verifyEd25519(p[2], `${p[0]}.${p[1]}`, k.x)) return { ok: false, error: "bad_signature" };
  try { return { ok: true, payload: JSON.parse(Buffer.from(p[1], "base64url").toString("utf8")) as T }; } catch { return { ok: false, error: "malformed_payload" }; }
}

export const contentDigest = (body: string | Uint8Array) => `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;

export function signatureBase(c: Record<string, string>, params: string): string {
  return [...COVERED.map((k) => `"${k}": ${c[k] ?? ""}`), `"@signature-params": ${params}`].join("\n");
}

export type SigCheck = { ok: true; keyid: string; nonce: string; created: number } | { ok: false; error: string };

export function verifyRequestSignature(o: {
  method: string; url: string; headers: Headers; body: string; agentPublicKey: string; expectedKeyid: string; seenNonce: (n: string) => boolean; maxAgeS?: number;
}): SigCheck {
  const h = o.headers, input = h.get("signature-input"), sigHeader = h.get("signature"), passport = h.get("agent-passport");
  if (!input || !sigHeader || !passport) return { ok: false, error: "unsigned_request" };
  const params = input.replace(/^sig1=/, "");
  const created = Number(/;created=(\d+)/.exec(params)?.[1]);
  const expires = Number(/;expires=(\d+)/.exec(params)?.[1]);
  const nonce = /;nonce="([^"]+)"/.exec(params)?.[1];
  const keyid = /;keyid="([^"]+)"/.exec(params)?.[1];
  const covered = /^\(([^)]*)\)/.exec(params)?.[1];
  const now = Math.floor(Date.now() / 1000), maxAge = o.maxAgeS ?? 60;
  if (!created || !expires || !nonce || !keyid) return { ok: false, error: "bad_signature_params" };
  if (covered !== COVERED.map((k) => `"${k}"`).join(" ")) return { ok: false, error: "signature_does_not_cover_required_components" };
  if (keyid !== o.expectedKeyid) return { ok: false, error: "keyid_not_bound_to_passport" };
  if (created > now + 5 || expires < now || expires - created > maxAge) return { ok: false, error: "signature_expired" };
  const digest = contentDigest(o.body);
  if (h.get("content-digest") !== digest) return { ok: false, error: "content_digest_mismatch" };
  const u = new URL(o.url);
  const base = signatureBase({ "@method": o.method.toUpperCase(), "@authority": u.host, "@path": u.pathname, "content-digest": digest, "agent-passport": passport }, params);
  const sig = /^sig1=:(.+):$/.exec(sigHeader)?.[1];
  if (!sig || !verifyEd25519(Buffer.from(sig, "base64").toString("base64url"), base, o.agentPublicKey)) return { ok: false, error: "bad_request_signature" };
  if (o.seenNonce(nonce)) return { ok: false, error: "replayed_nonce" };
  return { ok: true, keyid, nonce, created };
}

/** Core guard: give it a Web Request, get a verdict. Reads the body from a clone, so the request stays usable. */
export function agentPassportGuard(opts: GuardOptions) {
  const seen = new Map<string, number>();
  const seenNonce = (n: string) => {
    const now = Date.now();
    for (const [k, exp] of seen) if (exp < now) seen.delete(k);
    if (seen.has(n)) return true;
    seen.set(n, now + 2 * 1000 * (opts.maxAgeS ?? 60));
    return false;
  };
  const reject = async (status: 401 | 403, error: string, agent?: string): Promise<GuardResult> => {
    const r = { ok: false as const, status, error, agent };
    await opts.onReject?.(r);
    return r;
  };
  return async function verify(req: Request): Promise<GuardResult> {
    const body = ["GET", "HEAD"].includes(req.method) ? "" : await req.clone().text();
    const passport = req.headers.get("agent-passport");
    const agent = req.headers.get("signature-agent") ?? undefined;
    if (!passport) return reject(401, "no_agent_passport", agent);
    let iss = "";
    try { iss = JSON.parse(Buffer.from(passport.split(".")[1] ?? "", "base64url").toString("utf8")).iss; } catch { /* handled below */ }
    const issuer = opts.issuers.find((i) => i.iss === iss);
    if (!issuer) return reject(401, "passport_untrusted_issuer", agent);
    const v = verifyJws<PassportClaims>(passport, await issuer.jwks().catch(() => []));
    if (!v.ok) return reject(401, `passport_${v.error}`, agent);
    const c = v.payload;
    if (c.exp <= Math.floor(Date.now() / 1000)) return reject(401, "passport_expired", agent);
    if (await opts.isRevoked(c.jti)) return reject(403, "passport_revoked", agent);
    if (opts.audience && !c.scope?.merchants?.includes(opts.audience)) return reject(403, "merchant_not_in_passport_scope", agent);
    const sig = verifyRequestSignature({ method: req.method, url: req.url, headers: req.headers, body, agentPublicKey: c.cnf.x, expectedKeyid: c.cnf.kid, seenNonce, maxAgeS: opts.maxAgeS });
    if (!sig.ok) return reject(401, sig.error, agent);
    return { ok: true, claims: c, passport };
  };
}

/** JWKS fetcher with a short cache: merchants verify offline from public keys. */
export function cachedJwks(url: string, ttlMs = 60_000) {
  let cache: { at: number; keys: Jwk[] } | null = null;
  return async (): Promise<Jwk[]> => {
    if (cache && Date.now() - cache.at < ttlMs) return cache.keys;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`jwks fetch failed ${r.status}`);
    cache = { at: Date.now(), keys: ((await r.json()) as { keys: Jwk[] }).keys };
    return cache.keys;
  };
}

/** Revocation list checker ({"revoked": [jti...]}), cached briefly, FAIL CLOSED when the issuer is unreachable. */
export function revocationListChecker(url: string, ttlMs = 1000) {
  let cache = { at: 0, list: new Set<string>(), ok: false };
  return async (jti: string) => {
    if (Date.now() - cache.at > ttlMs) {
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error(String(r.status));
        cache = { at: Date.now(), list: new Set(((await r.json()) as { revoked: string[] }).revoked), ok: true };
      } catch {
        cache = { at: Date.now(), list: new Set(), ok: false };
      }
    }
    return !cache.ok || cache.list.has(jti);
  };
}

// ---------------- framework adapters ----------------
/** Hono: app.use("/mcp", honoAgentPassport(opts)); then c.get("agentPassport") */
export function honoAgentPassport(opts: GuardOptions) {
  const verify = agentPassportGuard(opts);
  return async (c: any, next: () => Promise<void>) => {
    const r = await verify(c.req.raw);
    if (!r.ok) return c.json({ error: "agent_not_verified", reason: r.error }, r.status);
    c.set("agentPassport", r.claims);
    await next();
  };
}

// Express: app.use("/mcp", express.text({ type: "application/json" }), expressAgentPassport(opts)); then req.agentPassport
export function expressAgentPassport(opts: GuardOptions) {
  const verify = agentPassportGuard(opts);
  return async (req: any, res: any, next: (e?: unknown) => void) => {
    try {
      const url = `${req.protocol}://${req.get("host")}${req.originalUrl}`;
      const body = typeof req.body === "string" ? req.body : req.body && Object.keys(req.body).length ? JSON.stringify(req.body) : "";
      const headers = new Headers(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)]) as [string, string][]);
      const r = await verify(new Request(url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body }));
      if (!r.ok) return res.status(r.status).json({ error: "agent_not_verified", reason: r.error });
      req.agentPassport = r.claims;
      next();
    } catch (e) {
      next(e);
    }
  };
}
