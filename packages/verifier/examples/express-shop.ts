// Same with Express (npm i express). The body must be read as raw text so the content-digest can be checked.
import express from "express";
import { expressAgentPassport, cachedJwks, revocationListChecker } from "../src/index.ts";

const ISSUER_URL = process.env.ISSUER_URL ?? "http://localhost:4000";
const app = express();
app.use("/agent", express.text({ type: "application/json" }), expressAgentPassport({
  issuers: [{ iss: "agent-passport-issuer", jwks: cachedJwks(`${ISSUER_URL}/.well-known/jwks.json`) }],
  isRevoked: revocationListChecker(`${ISSUER_URL}/api/revocations`),
  audience: "my-shop",
}));
app.post("/agent/hello", (req: any, res) => res.json({ hello: req.agentPassport.principal }));
app.listen(4101, () => console.log("shop on :4101"));
