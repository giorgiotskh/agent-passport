// Verifies an incoming agent request: passport (issuer signature, expiry, revocation, scope)
// + HTTP message signature made with the key the passport is bound to (+ nonce replay cache).
// Used by the merchant bot wall and by the control plane's agent-facing MCP endpoint.
import { verifyJws, type Jwk } from "./crypto.ts";
import { verifyRequest } from "./httpsig.ts";
import type { PassportClaims } from "./types.ts";
import { ISSUER } from "./types.ts";

export type VerifyResult =
  | { ok: true; claims: PassportClaims; passport: string }
  | { ok: false; status: 401 | 403; error: string; agent?: string };

export function makeAgentVerifier(opts: {
  getIssuerJwks: () => Promise<Jwk[]>;
  isRevoked: (jti: string) => Promise<boolean>;
  audience?: string; // merchant id that must be in passport scope
}) {
  const seen = new Map<string, number>();
  const seenNonce = (n: string) => {
    const now = Date.now();
    for (const [k, exp] of seen) if (exp < now) seen.delete(k);
    if (seen.has(n)) return true;
    seen.set(n, now + 120_000);
    return false;
  };

  return async function verifyAgent(req: Request, body: string): Promise<VerifyResult> {
    const passport = req.headers.get("agent-passport");
    const agent = req.headers.get("signature-agent") ?? undefined;
    if (!passport) return { ok: false, status: 401, error: "no_agent_passport", agent };
    const v = verifyJws<PassportClaims>(passport, await opts.getIssuerJwks());
    if (!v.ok) return { ok: false, status: 401, error: `passport_${v.error}`, agent };
    const c = v.payload;
    const now = Math.floor(Date.now() / 1000);
    if (c.iss !== ISSUER) return { ok: false, status: 401, error: "passport_untrusted_issuer", agent };
    if (c.exp <= now) return { ok: false, status: 401, error: "passport_expired", agent };
    if (await opts.isRevoked(c.jti)) return { ok: false, status: 403, error: "passport_revoked", agent };
    if (opts.audience && !c.scope.merchants.includes(opts.audience))
      return { ok: false, status: 403, error: "merchant_not_in_passport_scope", agent };
    const sig = verifyRequest({
      method: req.method, url: req.url, headers: req.headers, body,
      agentPublicKey: c.cnf.x, expectedKeyid: c.cnf.kid, seenNonce,
    });
    if (!sig.ok) return { ok: false, status: 401, error: sig.error, agent };
    return { ok: true, claims: c, passport };
  };
}

/** JWKS fetcher with a short cache (merchants verify offline from public keys). */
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
