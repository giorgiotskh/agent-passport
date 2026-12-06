// Fresh state for recording: move the control-plane DB aside (keys in data/keys/ are kept, so the issuer and agent identities stay the same).
//   npm run reset      only reset (stop `npm run dev` first)
//   npm run record     reset + start the stack + register the demo agent + print the recording URL
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const dbPath = process.env.CONTROL_DB ?? "./data/control.db";
const old = join("data", "old");
export function resetDb(): void {
  mkdirSync(old, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (const suffix of ["", "-shm", "-wal"]) {
    const f = dbPath + suffix;
    if (!existsSync(f)) continue;
    try { renameSync(f, join(old, `${f.split(/[\/]/).pop()}.${stamp}`)); }
    catch { console.error(`Cannot move ${f}: is \`npm run dev\` still running? Stop it (Ctrl+C) and retry.`); process.exit(1); }
  }
  console.log("✔ fresh database (old one is in data/old/)");
}

resetDb();
if (process.argv.includes("--start")) {
  const dev = spawn("npm run dev", { shell: true, stdio: "inherit" });
  const CONTROL = process.env.CONTROL_URL ?? "http://localhost:4000", MERCHANT = process.env.MERCHANT_URL ?? "http://localhost:4001";
  const up = async () => { try { await fetch(CONTROL + "/api/audit/verify"); await fetch(MERCHANT + "/.well-known/jwks.json"); return true; } catch { return false; } };
  for (let i = 0; i < 60 && !(await up()); i++) await new Promise((r) => setTimeout(r, 500));
  spawnSync("npx tsx src/agent/cli.ts --register", { shell: true, stdio: "inherit" });
  console.log("\n● Ready. Open  ${CONTROL}/?record=1&lang=en   (add &lang=ka for Georgian)   shop: ${MERCHANT}/shop\n");
  dev.on("exit", (c) => process.exit(c ?? 0));
}
