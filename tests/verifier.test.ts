import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { honoAgentPassport } from "../packages/verifier/src/index.ts";
import { newKeyPair, signJws, toJwk } from "../src/shared/crypto.ts";
import { signRequest } from "../src/shared/httpsig.ts";

const issuer = newKeyPair("issuer");
const agent = newKeyPair("agent");
const passport = (o: object = {}) => signJws({ iss: "agent-passport-issuer", sub: "agent:x", principal: "Nino", mandate_id: "m1", cnf: { kid: agent.kid, x: agent.publicKey }, scope: { merchants: ["my-shop"] }, iat: 0, exp: Math.floor(Date.now() / 1000) + 600, jti: "pp1", ...o }, issuer);
const revoked = new Set<string>();
const app = new Hono();
app.use("/agent/*", honoAgentPassport({ issuers: [{ iss: "agent-passport-issuer", jwks: async () => [toJwk(issuer)] }], isRevoked: async (j) => revoked.has(j), audience: "my-shop" }));
app.post("/agent/hello", (c) => c.json({ hello: (c.get as any)("agentPassport").principal }));

const send = (pp: string, key = agent) => {
  const url = "http://shop.test/agent/hello", body = '{"hi":1}';
  return app.request(url, { method: "POST", body, headers: { "content-type": "application/json", ...signRequest({ method: "POST", url, body, passport: pp, keyid: agent.kid, secretKey: key.secretKey, agentId: "agent:x" }) } });
};

test("verified agent gets in (Hono adapter)", async () => {
  const r = await send(passport());
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { hello: "Nino" });
});
test("no passport -> 401", async () => assert.equal((await app.request("http://shop.test/agent/hello", { method: "POST", body: "{}" })).status, 401));
test("passport for another merchant -> 403", async () => assert.equal((await send(passport({ scope: { merchants: ["other"] } }))).status, 403));
test("revoked passport -> 403", async () => {
  revoked.add("pp9");
  assert.equal((await send(passport({ jti: "pp9" }))).status, 403);
});
test("wrong signing key -> 401", async () => assert.equal((await send(passport(), newKeyPair("x"))).status, 401));
