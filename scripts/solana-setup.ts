// Creates devnet keypairs (gitignored) and funds them with devnet SOL. Test funds only.
import { LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { connection, loadKeypair, balanceSol, RPC_URL } from "../src/payments/solana.ts";

const payer = await loadKeypair("solana-payer");
const merchant = await loadKeypair("solana-merchant");
console.log("RPC:", RPC_URL);
console.log("payer (control-plane signer):", payer.publicKey.toBase58());
console.log("merchant (Gudauri Gear):     ", merchant.publicKey.toBase58());
if ((await balanceSol(payer.publicKey)) < 0.05) {
  try {
    const sig = await connection.requestAirdrop(payer.publicKey, LAMPORTS_PER_SOL);
    await connection.confirmTransaction(sig, "confirmed");
    console.log("airdrop ok:", sig);
  } catch (e) {
    console.log("airdrop failed (devnet faucet is rate-limited). Fund the payer manually at https://faucet.solana.com :", payer.publicKey.toBase58());
    console.log(String((e as Error).message).slice(0, 200));
  }
}
if ((await balanceSol(merchant.publicKey)) < 0.005 && (await balanceSol(payer.publicKey)) > 0.02) {
  const sig = await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: merchant.publicKey, lamports: 10_000_000 })), [payer]);
  console.log("seeded merchant account (rent + refund fees):", sig);
}
console.log("balances: payer", await balanceSol(payer.publicKey), "SOL; merchant", await balanceSol(merchant.publicKey), "SOL");
