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
    git("commit", "-m", "Publish round data");
    git("pull", "--rebase"); // someone else may have pushed since this run checked the repository out
    git("push");
  },
  log,
});
const interval = Number(env("INTERVAL_SECONDS", "60")) * 1000;
const once = process.env.RUN_ONCE === "1";

const describe = (r) => ({
  idle: "no prize waiting", "no-holders": "nobody holds the minimum, no snapshot taken",
  committed: `round ${r.round}: snapshot of ${r.holders} holders at block ${r.block} committed`,
  review: `round ${r.round}: snapshot in review, ${r.secondsLeft}s left`, drawn: `round ${r.round}: randomness requested`,
  waiting: `round ${r.round}: waiting for randomness`, redrawn: `round ${r.round}: randomness requested again`,
  claimed: `round ${r.round}: #${r.tokenId} delivered to ${r.winner}, tx ${r.hash}`,
}[r.action]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

await bot.checkOperator();
log(`round keeper for vault ${bot.vault.target}, operator ${wallet.address}`);

if (process.env.VOID_ROUND) {
  const number = Number(process.env.VOID_ROUND);
  log((await bot.voidRound(number)) ? `round ${number}: snapshot withdrawn, its prize is back in the queue` : `round ${number} is not in review, nothing withdrawn`);
}

if (once) {
  // A scheduled run: keep stepping the round for a few minutes instead of doing one step and leaving,
  // so a draw is requested the moment review ends, the prize goes out as soon as randomness arrives,
  // and the next round's snapshot follows straight after.
  const deadline = Date.now() + Number(env("RUN_SECONDS", "420")) * 1000;
  const waitNear = Number(env("WAIT_FOR_REVIEW_SECONDS", "300")); // stay and wait if the review ends within this long
  let failed = false;
  while (Date.now() < deadline) {
    let r;
    try { r = await bot.tick(); } catch (error) { log("error:", explain(error)); failed = true; break; }
    log(describe(r));
    if (r.action === "idle" || r.action === "no-holders" || r.action === "committed") break; // nothing more to do for a while
    if (r.action === "review") {
      if (r.secondsLeft > waitNear || Date.now() + (r.secondsLeft + 5) * 1000 > deadline) break;
      await sleep((r.secondsLeft + 3) * 1000);
    } else if (r.action === "claimed") continue; // straight on to the next round's snapshot
    else await sleep(10000); // drawn / redrawn / waiting: check again shortly for the random number
  }
  process.exit(failed ? 1 : 0);
}

for (;;) {
  try { log(describe(await bot.tick())); } catch (error) { log("error:", explain(error)); }
  await sleep(interval);
}
