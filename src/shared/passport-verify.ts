// Thin wrapper kept for the control plane: same guard the merchant uses (packages/verifier).
export { agentPassportGuard, cachedJwks, revocationListChecker, type GuardResult } from "../../packages/verifier/src/index.ts";
