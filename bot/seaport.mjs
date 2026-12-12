// Turning OpenSea's fulfilment answer into Seaport calldata, and choosing which listing to buy.
import { Interface } from "ethers";

const OFFER = "tuple(uint8 itemType, address token, uint256 identifierOrCriteria, uint256 startAmount, uint256 endAmount)";
const CONSIDERATION = "tuple(uint8 itemType, address token, uint256 identifierOrCriteria, uint256 startAmount, uint256 endAmount, address recipient)";
const PARAMETERS = `tuple(address offerer, address zone, ${OFFER}[] offer, ${CONSIDERATION}[] consideration, uint8 orderType, uint256 startTime, uint256 endTime, bytes32 zoneHash, uint256 salt, bytes32 conduitKey, uint256 totalOriginalConsiderationItems)`;
const ORDER = `tuple(${PARAMETERS} parameters, bytes signature)`;
const ADVANCED = `tuple(${PARAMETERS} parameters, uint120 numerator, uint120 denominator, bytes signature, bytes extraData)`;
const RESOLVER = "tuple(uint256 orderIndex, uint8 side, uint256 index, uint256 identifier, bytes32[] criteriaProof)";
const BASIC = "tuple(address considerationToken, uint256 considerationIdentifier, uint256 considerationAmount, address offerer, address zone, address offerToken, uint256 offerIdentifier, uint256 offerAmount, uint8 basicOrderType, uint256 startTime, uint256 endTime, bytes32 zoneHash, uint256 salt, bytes32 offererConduitKey, bytes32 fulfillerConduitKey, uint256 totalOriginalAdditionalRecipients, tuple(uint256 amount, address recipient)[] additionalRecipients, bytes signature)";

export const seaport = new Interface([
  `function fulfillBasicOrder(${BASIC} parameters) payable returns (bool)`,
  `function fulfillBasicOrder_efficient_6GL6yc(${BASIC} parameters) payable returns (bool)`,
  `function fulfillOrder(${ORDER} order, bytes32 fulfillerConduitKey) payable returns (bool)`,
  `function fulfillAdvancedOrder(${ADVANCED} advancedOrder, ${RESOLVER}[] criteriaResolvers, bytes32 fulfillerConduitKey, address recipient) payable returns (bool)`,
]);

// The only Seaport entry points the vault accepts (RaffleVault.buy).
const ARGS = {
  fulfillBasicOrder: (d) => [d.parameters],
  fulfillBasicOrder_efficient_6GL6yc: (d) => [d.parameters],
  fulfillOrder: (d) => [d.order, d.fulfillerConduitKey],
  fulfillAdvancedOrder: (d) => [d.advancedOrder, d.criteriaResolvers, d.fulfillerConduitKey, d.recipient],
};

/** Calldata for `fulfillment_data.transaction` as OpenSea returns it. Throws on anything the vault would refuse. */
export function encodeSeaportCall(transaction) {
  const name = String(transaction.function).split("(")[0];
  const args = ARGS[name];
  if (!args) throw new Error(`OpenSea asked for ${name}, which the vault does not accept`);
  let data = seaport.encodeFunctionData(name, args(transaction.input_data));
  const suffix = transaction.calldata_suffix;
  if (suffix) data += String(suffix).replace(/^0x/, "");
  return data;
}

const NATIVE = "0x0000000000000000000000000000000000000000";

/**
 * Listings the vault can buy, cheapest first: one ERC-721 of `nft`, priced and paid in BNB, not one of `skip` (token ids as strings).
 * Each is { orderHash, protocolAddress, tokenId, priceWei }. A token listed twice appears once, at its lower price.
 */
export function rankListings(listings, nft, skip = new Set()) {
  const byToken = new Map();
  for (const l of listings ?? []) {
    const offer = l?.protocol_data?.parameters?.offer;
    const current = l?.price?.current;
    if (!Array.isArray(offer) || offer.length !== 1 || !current) continue;
    const item = offer[0];
    if (Number(item.itemType) !== 2) continue; // 2 = ERC-721
    if (String(item.token).toLowerCase() !== nft.toLowerCase()) continue;
    if (String(current.currency).toUpperCase() !== "BNB" && String(current.currency).toLowerCase() !== NATIVE) continue;
    const paysInNative = (l.protocol_data.parameters.consideration ?? []).every((c) => Number(c.itemType) === 0);
    if (!paysInNative) continue;
    const tokenId = BigInt(item.identifierOrCriteria);
    if (skip.has(tokenId.toString())) continue;
    const priceWei = BigInt(current.value);
    if (priceWei <= 0n) continue;
    const known = byToken.get(tokenId);
    if (!known || priceWei < known.priceWei) byToken.set(tokenId, { orderHash: l.order_hash, protocolAddress: l.protocol_address, tokenId, priceWei });
  }
  return [...byToken.values()].sort((a, b) => (a.priceWei < b.priceWei ? -1 : a.priceWei > b.priceWei ? 1 : 0));
}

/** The cheapest of those, or null. */
export const pickListing = (listings, nft, skip) => rankListings(listings, nft, skip)[0] ?? null;

/** What the contract's price cap should become before buying at `priceWei`, or null to leave it alone. */
export function nextCap(priceWei, capWei, marginPercent) {
  const target = priceWei + (priceWei * BigInt(marginPercent)) / 100n;
  if (priceWei > capWei) return target; // floor rose above the cap
  if (capWei > priceWei * 2n) return target; // floor fell: do not leave a cap far above it
  return null;
}
