// A merchant that welcomes verified AI agents, in ~10 lines. Run: npx tsx packages/verifier/examples/hono-shop.ts
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { honoAgentPassport, cachedJwks, revocationListChecker } from "../src/index.ts";

const ISSUER_URL = process.env.ISSUER_URL ?? "http://localhost:4000";
const app = new Hono();
app.use("/agent/*", honoAgentPassport({
  issuers: [{ iss: "agent-passport-issuer", jwks: cachedJwks(`${ISSUER_URL}/.well-known/jwks.json`) }],
  isRevoked: revocationListChecker(`${ISSUER_URL}/api/revocations`),
  audience: "my-shop",
}));
app.post("/agent/hello", (c) => c.json({ hello: (c.get as any)("agentPassport").principal }));
serve({ fetch: app.fetch, port: 4100 }, () => console.log("shop on :4100"));
