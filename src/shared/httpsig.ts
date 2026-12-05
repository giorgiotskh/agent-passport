// Agent side of HTTP Message Signatures (RFC 9421 style, modelled on Web Bot Auth): signs requests.
// Verification lives in the reusable package packages/verifier (one implementation for everyone).
import { sign, nonce as mkNonce } from "./crypto.ts";
import { COVERED, contentDigest, signatureBase, verifyRequestSignature } from "../../packages/verifier/src/index.ts";

export const SIG_MAX_AGE_S = 60;
export { contentDigest };
export const verifyRequest = verifyRequestSignature;

export function signRequest(opts: {
  method: string; url: string; body?: string; passport: string; keyid: string; secretKey: string; agentId: string;
}): Record<string, string> {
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
