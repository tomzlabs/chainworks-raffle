import { test } from "node:test";
import assert from "node:assert/strict";
import { ZeroAddress, ZeroHash } from "ethers";
import { encodeSeaportCall, nextCap, pickListing, rankListings, seaport } from "../seaport.mjs";

const NFT = "0x54683e1ebcec68a60ad702082ac68338cf8949fa";
const SELLER = "0x8ba1f109551bD432803012645Ac136ddd64DBA72";
const parameters = (tokenId, price) => ({
  offerer: SELLER, zone: ZeroAddress,
  offer: [{ itemType: 2, token: NFT, identifierOrCriteria: String(tokenId), startAmount: "1", endAmount: "1" }],
  consideration: [{ itemType: 0, token: ZeroAddress, identifierOrCriteria: "0", startAmount: String(price), endAmount: String(price), recipient: SELLER }],
  orderType: 0, startTime: "1", endTime: "2", zoneHash: ZeroHash, salt: "7", conduitKey: ZeroHash, totalOriginalConsiderationItems: 1,
});
const listing = (tokenId, price, change = {}) => ({
  order_hash: "0x" + String(tokenId).padStart(64, "0"), chain: "bsc", protocol_address: "0x0000000000000068F116a894984e2DB1123eB395",
  price: { current: { currency: "BNB", decimals: 18, value: String(price) } },
  protocol_data: { parameters: parameters(tokenId, price), signature: "0x" }, ...change,
});

test("the encoder's selectors are the ones the vault allows", () => {
  const selector = (name) => seaport.getFunction(name).selector;
  assert.equal(selector("fulfillBasicOrder"), "0xfb0f3ee1");
  assert.equal(selector("fulfillBasicOrder_efficient_6GL6yc"), "0x00000000");
  assert.equal(selector("fulfillOrder"), "0xb3a34c4c");
  assert.equal(selector("fulfillAdvancedOrder"), "0xe7acab24");
});

test("OpenSea's fulfilment answer becomes calldata that decodes back to the same order", () => {
  const order = { parameters: parameters(941, 70n * 10n ** 15n), signature: "0x1234" };
  const data = encodeSeaportCall({ function: "fulfillOrder(((address,address,(uint8,address,uint256,uint256,uint256)[],...),bytes),bytes32)", input_data: { order, fulfillerConduitKey: ZeroHash } });
  assert.ok(data.startsWith("0xb3a34c4c"));
  const decoded = seaport.decodeFunctionData("fulfillOrder", data);
  assert.equal(decoded.order.parameters.offer[0].identifierOrCriteria, 941n);
  assert.equal(decoded.order.signature, "0x1234");
  const advanced = encodeSeaportCall({ function: "fulfillAdvancedOrder", calldata_suffix: "0xabcd", input_data: { advancedOrder: { ...order, numerator: 1, denominator: 1, extraData: "0x" }, criteriaResolvers: [], fulfillerConduitKey: ZeroHash, recipient: ZeroAddress } });
  assert.ok(advanced.startsWith("0xe7acab24") && advanced.endsWith("abcd"));
  assert.throws(() => encodeSeaportCall({ function: "matchOrders", input_data: {} }), /does not accept/);
});

test("the bot picks the cheapest listing it can actually buy", () => {
  const usdt = listing(5, 10, { price: { current: { currency: "USDT", decimals: 18, value: "10" } } });
  const otherCollection = listing(6, 20);
  otherCollection.protocol_data.parameters.offer[0].token = SELLER;
  const bundle = listing(7, 30);
  bundle.protocol_data.parameters.offer.push(bundle.protocol_data.parameters.offer[0]);
  const all = [listing(1, 900), usdt, otherCollection, bundle, listing(2, 500), listing(3, 700)];
  assert.deepEqual(pickListing(all, NFT), { orderHash: all[4].order_hash, protocolAddress: all[4].protocol_address, tokenId: 2n, priceWei: 500n });
  assert.equal(pickListing(all, NFT, new Set(["2"])).tokenId, 3n); // already in the vault: take the next one
  assert.equal(pickListing([usdt, bundle], NFT), null);
  assert.equal(pickListing(undefined, NFT), null);
  // the full ranking is cheapest first, one entry per token
  assert.deepEqual(rankListings([...all, listing(3, 600)], NFT).map((l) => [l.tokenId, l.priceWei]), [[2n, 500n], [3n, 600n], [1n, 900n]]);
});

test("the cap follows the floor up, and comes back down when the floor falls", () => {
  assert.equal(nextCap(100n, 90n, 5), 105n);
  assert.equal(nextCap(100n, 105n, 5), null);
  assert.equal(nextCap(100n, 200n, 5), null);
  assert.equal(nextCap(100n, 201n, 5), 105n);
});
