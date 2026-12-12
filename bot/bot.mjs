// The buyback rule: buy the cheapest BNB listing the pool can pay for. If that one cannot be bought
// (someone else got it first, the order was cancelled, the marketplace refuses), move on to the next cheapest.
import { Contract, formatEther } from "ethers";
import { encodeSeaportCall, nextCap, rankListings } from "./seaport.mjs";

export const VAULT_ABI = [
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
  "error NotAuthorized()", "error Reentrancy()", "error PriceTooHigh()", "error BadSeaportCall()", "error AlreadyOwned()", "error NotDelivered()", "error ReserveNeeded()",
];

/**
 * @param wallet ethers signer of the vault's operator
 * @param vaultAddress RaffleVault
 * @param api OpenSea API base URL; apiKey its key
 * @param chain OpenSea chain name; slug collection slug
 * @param marginPercent how far above the price paid the contract's cap is set
 * @param ceilingWei never pay more than this for one NFT (null = no ceiling)
 * @param maxTries how many listings one check may try before giving up until the next check
 * @param dryRun only report, send nothing
 */
export function makeBot({ wallet, vaultAddress, api, apiKey, chain, slug, marginPercent = 5, ceilingWei = null, maxTries = 5, dryRun = true, log = () => {} }) {
  const vault = new Contract(vaultAddress, VAULT_ABI, wallet);

  async function opensea(path, body) {
    const response = await fetch(api + path, {
      method: body ? "POST" : "GET",
      headers: { accept: "application/json", "x-api-key": apiKey, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`OpenSea ${path.split("?")[0]} answered ${response.status}: ${(await response.text()).slice(0, 160)}`);
    return response.json();
  }

  async function checkOperator() {
    const [operator, mine] = await Promise.all([vault.operator(), wallet.getAddress()]);
    if (operator.toLowerCase() !== mine.toLowerCase()) throw new Error(`this key is ${mine}, but the vault's operator is ${operator}`);
  }

  /** Try to buy one listing. Returns the receipt, or throws without having spent vault money. */
  async function buyOne(listing, seaportAddress) {
    const { fulfillment_data: fulfillment } = await opensea("/listings/fulfillment_data", {
      listing: { hash: listing.orderHash, chain, protocol_address: listing.protocolAddress },
      fulfiller: { address: vaultAddress },
    });
    const transaction = fulfillment.transaction;
    if (String(transaction.to).toLowerCase() !== seaportAddress.toLowerCase()) throw new Error(`order is for ${transaction.to}, the vault only pays ${seaportAddress}`);
    const value = BigInt(transaction.value);
    if (value > listing.priceWei + listing.priceWei / 100n) throw new Error(`fulfilment asks for ${formatEther(value)} BNB but the listing said ${formatEther(listing.priceWei)}`);
    if (ceilingWei !== null && value > ceilingWei) throw new Error("fulfilment value is above the ceiling");
    const call = encodeSeaportCall(transaction);
    if (dryRun) return { dryRun: true, value };

    const cap = await vault.maxPriceWei();
    const newCap = nextCap(value, cap, marginPercent);
    if (newCap) {
      log(`price cap ${formatEther(cap)} -> ${formatEther(newCap)} BNB`);
      await (await vault.setMaxPrice(newCap)).wait();
    }
    await vault.buy.staticCall(listing.tokenId, value, call); // a purchase that would fail is found out here, before anything is sent
    const receipt = await (await vault.buy(listing.tokenId, value, call)).wait();
    return { hash: receipt.hash, value };
  }

  /**
   * One check. Returns { action, ... }:
   *   "none" nothing listed; "ceiling" floor above the ceiling; "saving" pool cannot pay the floor yet;
   *   "bought" / "dry-run" with tokenId, valueWei, skipped; "failed" every listing tried could not be bought.
   */
  async function tick() {
    const [fin, feeReserve, nft, seaportAddress, prizes, round] = await Promise.all([
      vault.finances(), vault.maxDrawFeeWei(), vault.nft(), vault.seaport(), vault.prizes(), vault.currentRound(),
    ]);
    const owned = new Set(prizes.map(String));
    if (round.stage !== 0n) owned.add(round.tokenId.toString());

    const { listings } = await opensea(`/listings/collection/${slug}/best?limit=50`);
    const ranked = rankListings(listings, nft, owned);
    if (ranked.length === 0) return { action: "none" };

    const skipped = [];
    for (const listing of ranked.slice(0, maxTries)) {
      const { tokenId, priceWei } = listing;
      // listings are cheapest first: if this one is out of reach, so is every later one
      if (ceilingWei !== null && priceWei > ceilingWei) return skipped.length ? { action: "failed", skipped } : { action: "ceiling", priceWei };
      if (fin.poolWei < priceWei + feeReserve) return skipped.length ? { action: "failed", skipped } : { action: "saving", priceWei, poolWei: fin.poolWei };
      try {
        const done = await buyOne(listing, seaportAddress);
        if (done.dryRun) return { action: "dry-run", tokenId, valueWei: done.value, skipped };
        return { action: "bought", tokenId, valueWei: done.value, hash: done.hash, skipped };
      } catch (error) {
        const reason = String(error?.revert?.name ?? error?.reason ?? error?.shortMessage ?? error?.message ?? error).slice(0, 160);
        log(`#${tokenId} at ${formatEther(priceWei)} BNB could not be bought (${reason}), trying the next cheapest`);
        skipped.push({ tokenId, reason });
      }
    }
    return { action: "failed", skipped };
  }

  return { tick, checkOperator, vault };
}
