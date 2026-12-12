// Round keeper: snapshot -> draw -> deliver, plus paying out the developer share.
// Run with `npm run keeper` (reads .env). See env.example for the settings.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet, parseEther } from "ethers";
import { explain, makeRoundBot } from "./rounds.mjs";

const env = (name, fallback) => {
  const value = process.env[name] || fallback;
  if (value === undefined || value === "") throw new Error(`${name} is not set (see env.example)`);
  return value;
};
const log = (...parts) => console.log(new Date().toISOString(), ...parts);
const wallet = new Wallet(env("OPERATOR_PRIVATE_KEY"), new JsonRpcProvider(env("RPC_URL"), undefined, { batchMaxCount: 1 }));
const dataDir = env("SNAPSHOT_DIR", fileURLToPath(new URL("../web/snapshots", import.meta.url)));
const git = (...args) => execFileSync("git", args, { stdio: "inherit" });
// Transfer logs come from a node that serves eth_getLogs; everything else, including sending, goes through RPC_URL
const logProvider = new JsonRpcProvider(env("LOGS_RPC_URL", "https://bsc-rpc.publicnode.com"), undefined, { batchMaxCount: 1 });
const bot = makeRoundBot({
  wallet, vaultAddress: env("VAULT"), dataDir, dataUrl: env("SNAPSHOT_URL", "https://chainworks-raffle-web.vercel.app/snapshots"),
  startBlock: process.env.TOKEN_START_BLOCK ? Number(process.env.TOKEN_START_BLOCK) : undefined,
  exclude: (process.env.EXCLUDE ?? "").split(",").map((a) => a.trim()).filter(Boolean),
  excludeContracts: process.env.EXCLUDE_CONTRACTS !== "0",
  chunk: Number(env("LOG_CHUNK_BLOCKS", "5000")), logProvider,
  payDeveloperAboveWei: process.env.PAY_DEVELOPER_ABOVE_BNB ? parseEther(process.env.PAY_DEVELOPER_ABOVE_BNB) : null,
  // PUBLISH_GIT=1: push the snapshot file to the repository (the site serves it) before committing it on chain
  publish: async () => {
    if (process.env.PUBLISH_GIT !== "1") return;
    git("add", dataDir);
    if (!execFileSync("git", ["status", "--porcelain", dataDir]).toString().trim()) return; // already published
    git("commit", "-m", "Publish holder snapshot");
    git("push");
  },
  log,
});
const interval = Number(env("INTERVAL_SECONDS", "60")) * 1000;
const once = process.env.RUN_ONCE === "1";

await bot.checkOperator();
log(`round keeper for vault ${bot.vault.target}, operator ${wallet.address}`);
for (;;) {
  try {
    const r = await bot.tick();
    const text = {
      idle: "no prize waiting", "no-holders": "nobody holds the minimum, no snapshot taken",
      committed: `round ${r.round}: snapshot of ${r.holders} holders at block ${r.block} committed`,
      review: `round ${r.round}: snapshot in review`, drawn: `round ${r.round}: randomness requested`,
      waiting: `round ${r.round}: waiting for randomness`, redrawn: `round ${r.round}: randomness requested again`,
      claimed: `round ${r.round}: #${r.tokenId} delivered to ${r.winner}`,
    }[r.action];
    log(text);
  } catch (error) {
    log("error:", explain(error));
    if (once) process.exit(1);
  }
  if (once) break;
  await new Promise((resolve) => setTimeout(resolve, interval));
}
