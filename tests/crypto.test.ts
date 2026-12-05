import test from "node:test";
import assert from "node:assert/strict";
import { newKeyPair, signJws, verifyJws, toJwk, hashObject } from "../src/shared/crypto.ts";
import { signRequest, verifyRequest } from "../src/shared/httpsig.ts";

const issuer = newKeyPair("issuer");
const agent = newKeyPair("agent");

test("passport JWS verifies with issuer JWKS and fails with a forged key", () => {
  const t = signJws({ sub: "a", exp: 1 }, issuer);
  assert.ok(verifyJws(t, [toJwk(issuer)]).ok);
  const forger = newKeyPair("issuer");
  const forged = signJws({ sub: "a" }, { ...forger, kid: issuer.kid });
  assert.equal(verifyJws(forged, [toJwk(issuer)]).ok, false);
});

test("payload tampering breaks the signature", () => {
  const [h, , s] = signJws({ budget: 150 }, issuer).split(".");
  const p = Buffer.from(JSON.stringify({ budget: 99999 })).toString("base64url");
  assert.equal(verifyJws(`${h}.${p}.${s}`, [toJwk(issuer)]).ok, false);
});

test("canonical hash is key-order independent", () => assert.equal(hashObject({ a: 1, b: [1, 2] }), hashObject({ b: [1, 2], a: 1 })));

function signed(body = '{"x":1}') {
  const url = "http://localhost:4001/mcp";
  const headers = new Headers(signRequest({ method: "POST", url, body, passport: "PASSPORT", keyid: agent.kid, secretKey: agent.secretKey, agentId: "a" }));
  return { url, headers, body };
}
const seen = new Set<string>();
const check = (r: ReturnType<typeof signed>, o: Partial<Parameters<typeof verifyRequest>[0]> = {}) =>
  verifyRequest({ method: "POST", url: r.url, headers: r.headers, body: r.body, agentPublicKey: agent.publicKey, expectedKeyid: agent.kid, seenNonce: (n) => (seen.has(n) ? true : (seen.add(n), false)), ...o });

test("signed request verifies; replay is rejected", () => {
  const r = signed();
  assert.equal(check(r).ok, true);
  const again = check(r);
  assert.equal(again.ok, false);
  assert.equal((again as any).error, "replayed_nonce");
});
test("body tampering is rejected", () => {
  const r = signed();
  assert.equal((check({ ...r, body: '{"x":2}' }) as any).error, "content_digest_mismatch");
});
test("passport stolen by another key holder is useless", () => {
  const thief = newKeyPair("thief");
  assert.equal(check(signed(), { agentPublicKey: thief.publicKey }).ok, false);
});
