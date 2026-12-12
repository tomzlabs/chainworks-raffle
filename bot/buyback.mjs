// Buyback bot: whenever the vault can afford the cheapest listing of the collection, buy it.
// Run with `npm run buyback` (reads .env). See env.example for the settings.
import { Contract, JsonRpcProvider, Wallet, formatEther, parseEther } from "ethers";
import { encodeSeaportCall, nextCap, pickListing } from "./seaport.mjs";

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === "") throw new Error(`${name} is not set (see env.example)`);
  return value;
};
const API = "https://api.opensea.io/api/v2";
const VAULT_ABI = [
  "function finances() view returns (uint256 receivedWei, uint256 developerOwedWei, uint256 developerPaidWei, uint256 spentWei, uint256 poolWei)",
  "function maxPriceWei() view returns (uint256)",
  "function maxDrawFeeWei() view returns (uint256)",
  "function nft() view returns (address)",
  "function seaport() view returns (address)",
  "function operator() view returns (address)",
  "function prizes() view returns (uint256[])",
  "function currentRound() view returns (tuple(uint8 stage, uint48 snapshotBlock, uint48 committedAt, uint48 requestedAt, uint48 drawnAt, uint48 closedAt, address winner, bytes32 root, uint256 totalWeight, uint256 tokenId, uint256 requestId, uint256 winningTicket))",
  "function setMaxPrice(uint256 maxPriceWei)",
  "function buy(uint256 tokenId, uint256 priceWei, bytes seaportCall)",
];

const dryRun = process.env.DRY_RUN !== "0";
const chain = env("CHAIN", "bsc");
const slug = env("COLLECTION_SLUG", "chainworks-opensea-x-bnb");
const margin = Number(env("CAP_MARGIN_PERCENT", "5"));
const ceiling = process.env.CEILING_BNB ? parseEther(process.env.CEILING_BNB) : null;
const interval = Number(env("INTERVAL_SECONDS", "60")) * 1000;
const provider = new JsonRpcProvider(env("RPC_URL"));
const wallet = new Wallet(env("OPERATOR_PRIVATE_KEY"), provider);
const vault = new Contract(env("VAULT"), VAULT_ABI, wallet);
const log = (...parts) => console.log(new Date().toISOString(), ...parts);

async function opensea(path, body) {
  const response = await fetch(API + path, {
    method: body ? "POST" : "GET",
    headers: { accept: "application/json", "x-api-key": env("OPENSEA_API_KEY"), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`OpenSea ${path} answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return response.json();
}

async function tick() {
  const [fin, cap, feeReserve, nft, seaportAddress, prizes, round] = await Promise.all([
    vault.finances(), vault.maxPriceWei(), vault.maxDrawFeeWei(), vault.nft(), vault.seaport(), vault.prizes(), vault.currentRound(),
  ]);
  const owned = new Set(prizes.map(String));
  if (round.stage !== 0n) owned.add(round.tokenId.toString());

  const { listings } = await opensea(`/listings/collection/${slug}/best?limit=20`);
  const listing = pickListing(listings, nft, owned);
  if (!listing) return log("no BNB listing to buy right now");
  const { tokenId, priceWei } = listing;
  if (ceiling !== null && priceWei > ceiling) return log(`floor ${formatEther(priceWei)} BNB is above the ceiling ${formatEther(ceiling)} BNB, not buying`);
  if (fin.poolWei < priceWei + feeReserve) {
    return log(`floor ${formatEther(priceWei)} BNB (#${tokenId}); pool ${formatEther(fin.poolWei)} BNB, still saving`);
  }

  const { fulfillment_data: fulfillment } = await opensea("/listings/fulfillment_data", {
    listing: { hash: listing.orderHash, chain, protocol_address: listing.protocolAddress },
    fulfiller: { address: vault.target },
  });
  const transaction = fulfillment.transaction;
  if (String(transaction.to).toLowerCase() !== seaportAddress.toLowerCase()) throw new Error(`order is for ${transaction.to}, the vault only pays ${seaportAddress}`);
  const value = BigInt(transaction.value);
  if (value > priceWei + priceWei / 100n) throw new Error(`fulfilment asks for ${formatEther(value)} BNB but the listing said ${formatEther(priceWei)}`);
  if (ceiling !== null && value > ceiling) throw new Error("fulfilment value is above the ceiling");
  const call = encodeSeaportCall(transaction);

  const newCap = nextCap(value, cap, margin);
  log(`buying #${tokenId} for ${formatEther(value)} BNB` + (newCap ? `, cap ${formatEther(cap)} -> ${formatEther(newCap)} BNB` : "") + (dryRun ? " [dry run, nothing sent]" : ""));
  if (dryRun) return;
  if (newCap) await (await vault.setMaxPrice(newCap)).wait();
  await vault.buy.staticCall(tokenId, value, call); // fails here, for free, if the purchase would revert
  const receipt = await (await vault.buy(tokenId, value, call)).wait();
  log(`bought #${tokenId}, tx ${receipt.hash}`);
}

const operator = await vault.operator();
if (operator.toLowerCase() !== wallet.address.toLowerCase()) throw new Error(`this key is ${wallet.address}, but the vault's operator is ${operator}`);
log(`buyback bot for vault ${vault.target}, operator ${wallet.address}${dryRun ? ", dry run" : ""}`);
for (;;) {
  try { await tick(); } catch (error) { log("error:", error?.shortMessage ?? error?.message ?? error); }
  await new Promise((resolve) => setTimeout(resolve, interval));
}
