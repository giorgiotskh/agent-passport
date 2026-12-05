// npm run agent -- "მინდა სათხილამურო სათვალე 150 ლარამდე"   [--no-passport] [--no-firewall] [--register]
import "dotenv/config";
import { runAgent, registerAgent } from "./agent.ts";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const task = args.filter((a) => !a.startsWith("--")).join(" ") ||
  "მინდა კარგი სათხილამურო სათვალე გუდაურისთვის, მაქსიმუმ 150 ლარად. აირჩიე საუკეთესო და იყიდე.";

if (flags.has("--register")) {
  console.log("registered:", await registerAgent());
  process.exit(0);
}
console.log(`🛒 task: ${task}\n`);
const r = await runAgent(task, { usePassport: !flags.has("--no-passport"), useFirewall: !flags.has("--no-firewall") });
console.log(`\n=== RESULT (${r.ok ? "ok" : "stopped"}) ===\n${r.answer}`);
process.exit(0);
