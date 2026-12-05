# @agent-passport/verifier

**Let verified AI shopping agents in, keep unknown bots out.** A small, dependency-light verifier a Georgian online shop can drop in front of any endpoint (an MCP server, a REST API, a checkout).

Today a shop's bot protection cannot tell a legitimate shopping agent from a scraper, so both get blocked and the shop loses the sale. With this middleware, an agent that presents an **Agent Passport** (who it is, which person it acts for, what it may spend, signed by a trusted issuer such as the customer's bank) and **signs every request** with the key bound to that passport gets in. Everything else is rejected with a clear reason.

## What it checks

1. **Passport** (EdDSA JWT): signature from a trusted issuer's JWKS, not expired, not revoked (fail closed), and your merchant id is in its scope.
2. **HTTP Message Signature** (RFC 9421 shape, Web Bot Auth `tag="web-bot-auth"`), covering `@method @authority @path content-digest agent-passport`:
   - made with the key bound in the passport (`cnf`), so a stolen passport alone is useless;
   - fresh (≤ 60 s) with a single-use nonce, so replays fail;
   - body digest matches, so tampering fails.

Verification needs only **public keys**, with no call to the issuer per request except a cached revocation list.

## Integration (Hono, about 10 lines)

```ts
import { honoAgentPassport, cachedJwks, revocationListChecker } from "@agent-passport/verifier";

app.use("/agent/*", honoAgentPassport({
  issuers: [{ iss: "agent-passport-issuer", jwks: cachedJwks("https://issuer.example.ge/.well-known/jwks.json") }],
  isRevoked: revocationListChecker("https://issuer.example.ge/api/revocations"),
  audience: "my-shop",                       // your merchant id
}));
app.post("/agent/checkout", (c) => {
  const passport = c.get("agentPassport");   // { sub, principal, mandate_id, scope: { budget_total, categories, ... } }
  // ...
});
```

## Integration (Express)

```ts
import { expressAgentPassport, cachedJwks, revocationListChecker } from "@agent-passport/verifier";

app.use("/agent", express.text({ type: "application/json" }), expressAgentPassport({
  issuers: [{ iss: "agent-passport-issuer", jwks: cachedJwks("https://issuer.example.ge/.well-known/jwks.json") }],
  isRevoked: revocationListChecker("https://issuer.example.ge/api/revocations"),
  audience: "my-shop",
}));
```

Read the body as raw text, because the content digest is computed over the exact bytes.

## Any framework (Web `Request`)

```ts
const verify = agentPassportGuard({ issuers, isRevoked, audience: "my-shop" });
const r = await verify(request);            // { ok: true, claims } | { ok: false, status: 401|403, error }
```

Rejection reasons: `no_agent_passport`, `passport_untrusted_issuer`, `passport_bad_signature`, `passport_expired`, `passport_revoked`, `merchant_not_in_passport_scope`, `unsigned_request`, `keyid_not_bound_to_passport`, `signature_expired`, `content_digest_mismatch`, `bad_request_signature`, `replayed_nonce`.

## Publish your policy

Serve [`examples/agent-policy.json`](examples/agent-policy.json) at `/.well-known/agent-policy.json` so agents know what you require, whom you trust, and which rails you accept.

## Status

Part of the [Agent Passport](../../README.md) hackathon project. Used by the demo merchant ([src/merchant/server.ts](../../src/merchant/server.ts)) and the control plane. The nonce cache is in memory (per process); a multi-instance deployment needs a shared store (e.g. Redis with TTL). Not yet published to npm.
