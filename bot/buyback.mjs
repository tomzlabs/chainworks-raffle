// Buyback bot: whenever the vault can afford the cheapest listing of the collection, buy it.
// Run with `npm run buyback` (reads .env). See env.example for the settings.
import { JsonRpcProvider, Wallet, formatEther, parseEther } from "ethers";
import { makeBot } from "./bot.mjs";
import { explain } from "./rounds.mjs";

const env = (name, fallback) => {
  const value = process.env[name] || fallback;
  if (value === undefined || value === "") throw new Error(`${name} is not set (see env.example)`);
  return value;
};
const log = (...parts) => console.log(new Date().toISOString(), ...parts);
const dryRun = process.env.DRY_RUN !== "0";
const wallet = new Wallet(env("OPERATOR_PRIVATE_KEY"), new JsonRpcProvider(env("RPC_URL"), undefined, { batchMaxCount: 1 }));
const bot = makeBot({
  wallet, vaultAddress: env("VAULT"), api: env("OPENSEA_API_URL", "https://api.opensea.io/api/v2"), apiKey: env("OPENSEA_API_KEY"),
  chain: env("CHAIN", "bsc"), slug: env("COLLECTION_SLUG", "chainworks-opensea-x-bnb"),
  marginPercent: Number(env("CAP_MARGIN_PERCENT", "5")), ceilingWei: process.env.CEILING_BNB ? parseEther(process.env.CEILING_BNB) : null,
  maxTries: Number(env("MAX_TRIES", "5")), dryRun, log,
});
const interval = Number(env("INTERVAL_SECONDS", "60")) * 1000;

await bot.checkOperator();
log(`buyback bot for vault ${bot.vault.target}, operator ${wallet.address}${dryRun ? ", dry run" : ""}`);
const once = process.env.RUN_ONCE === "1"; // one check and exit, for scheduled runners
for (;;) {
  try {
    const r = await bot.tick();
    if (r.action === "none") log("no BNB listing to buy right now");
    else if (r.action === "ceiling") log(`floor ${formatEther(r.priceWei)} BNB is above the ceiling, not buying`);
    else if (r.action === "saving") log(`floor ${formatEther(r.priceWei)} BNB, pool ${formatEther(r.poolWei)} BNB, still saving`);
    else if (r.action === "dry-run") log(`would buy #${r.tokenId} for ${formatEther(r.valueWei)} BNB [dry run, nothing sent]`);
    else if (r.action === "bought") log(`bought #${r.tokenId} for ${formatEther(r.valueWei)} BNB, tx ${r.hash}`);
    else log(`nothing bought this time: ${r.skipped.length} listing(s) could not be bought`);
  } catch (error) {
    log("error:", explain(error));
    if (once) process.exit(1);
  }
  if (once) break;
  await new Promise((resolve) => setTimeout(resolve, interval));
}
