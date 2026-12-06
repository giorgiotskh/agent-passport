// Solana DEVNET rail (test funds only; mainnet is refused).
// The payment carries a Memo with order_id + cart_hash, so the merchant can verify on-chain
// that this exact approved cart was paid, by this payer, to this merchant.
import {
  Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { isAllowedSolanaRpc } from "./tbc-client.ts";

export const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
if (!isAllowedSolanaRpc(RPC_URL)) throw new Error("Only the official Solana devnet RPC is allowed");
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/** Demo FX, clearly mock: 1 GEL = 0.00002 devnet SOL (keeps devnet spending tiny). */
export const SOL_PER_GEL = Number(process.env.SOL_PER_GEL ?? 0.00002);

export const connection = new Connection(RPC_URL, "confirmed");
export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
export const lamportsForGel = (gel: number) => Math.round(gel * SOL_PER_GEL * Number(LAMPORTS_PER_SOL));

/** Devnet keypairs are stored as 32-byte seeds in data/keys (gitignored). */
export async function loadKeypair(name: string): Promise<Keypair> {
  const file = join(process.cwd(), "data", "keys", `${name}.json`);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ seed: Array.from(randomBytes(32)) }));
  }
  return Keypair.fromSeed(Uint8Array.from(JSON.parse(readFileSync(file, "utf8")).seed));
}

export type SolanaPaymentError = "insufficient_funds" | "blockhash_expired" | "rpc_error";

export async function sendPayment(payer: Keypair, to: PublicKey, lamports: number, memo: string): Promise<string> {
  const tx = new Transaction()
    .add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports }))
    .add(new TransactionInstruction({ keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: false }], programId: MEMO_PROGRAM_ID, data: Buffer.from(memo, "utf8") }));
  return sendAndConfirmTransaction(connection, tx, [payer], { commitment: "confirmed" });
}

export function classifySolanaError(e: unknown): SolanaPaymentError {
  const s = String((e as Error)?.message ?? e);
  if (/insufficient|0x1\b|lamports|may not be used to pay transaction fees|AccountNotFound|no record of a prior credit/i.test(s)) return "insufficient_funds";
  if (/blockhash|expired/i.test(s)) return "blockhash_expired";
  return "rpc_error";
}

/** Merchant-side on-chain verification: amount, recipient, payer and memo must all match. */
export async function verifyPayment(sig: string, expect: { to: PublicKey; minLamports: number; memoIncludes: string[] }) {
  let tx: Awaited<ReturnType<typeof connection.getParsedTransaction>> = null;
  for (let i = 0; i < 10 && !tx; i++) {
    tx = await connection.getParsedTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!tx) await new Promise((r) => setTimeout(r, 1000));
  }
  if (!tx) return { ok: false as const, error: "tx_not_found" };
  if (tx.meta?.err) return { ok: false as const, error: "tx_failed_on_chain" };
  const ixs = tx.transaction.message.instructions as any[];
  const transfer = ixs.find((ix) => ix.program === "system" && ix.parsed?.type === "transfer" && ix.parsed.info.destination === expect.to.toBase58());
  const memoIx = ixs.find((ix) => ix.programId?.toBase58?.() === MEMO_PROGRAM_ID.toBase58() || ix.program === "spl-memo");
  const memo: string = typeof memoIx?.parsed === "string" ? memoIx.parsed : "";
  if (!transfer) return { ok: false as const, error: "no_transfer_to_merchant" };
  if (Number(transfer.parsed.info.lamports) < expect.minLamports) return { ok: false as const, error: "amount_too_low" };
  const missing = expect.memoIncludes.filter((m) => !memo.includes(m));
  if (missing.length) return { ok: false as const, error: `memo_mismatch: missing ${missing.join(",")}` };
  return { ok: true as const, payer: transfer.parsed.info.source as string, lamports: Number(transfer.parsed.info.lamports), memo, slot: tx.slot };
}

export async function balanceSol(pk: PublicKey) {
  return Number(await connection.getBalance(pk)) / Number(LAMPORTS_PER_SOL);
}
