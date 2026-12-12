// The bot against a local chain and a stand-in OpenSea API: what happens when a purchase cannot go through.
// Needs the contract build: (cd ../contracts && npm install && npm run build)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
const ganache = createRequire(new URL("../../contracts/package.json", import.meta.url))("ganache"); // the test chain comes from the contracts workspace
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, Wallet, ZeroAddress, ZeroHash, parseEther } from "ethers";
import { makeBot } from "../bot.mjs";

const load = (name) => JSON.parse(readFileSync(new URL(`../../contracts/build/${name}.json`, import.meta.url), "utf8"));
const PORTAL = "0x027e3704fC5C16522e9393d04C60A3ac5c0d775f";
const DEV = "0x37953E3F9775e20BA227a8f22C876b7cCEE20c52";
const bnb = parseEther;
const tx = async (p) => (await p).wait();

let chain, api, provider, s;
const market = { listings: new Map(), gone: new Set(), down: false, wrongTo: false, inflate: false }; // what the stand-in API answers

before(async () => {
  chain = ganache.server({ logging: { quiet: true }, chain: { chainId: 97, hardfork: "merge" }, wallet: { unlockedAccounts: [PORTAL], totalAccounts: 5 } });
  await chain.listen(8601);
  provider = new JsonRpcProvider("http://127.0.0.1:8601", 97, { staticNetwork: true, cacheTimeout: -1 });
  const keys = Object.values(chain.provider.getInitialAccounts()).map((a) => a.secretKey);
  const [deployer, operator, seller, rival] = keys.map((k) => new Wallet(k, provider));
  const deploy = async (name, ...args) => { const a = load(name); const c = await new ContractFactory(a.abi, a.bytecode, deployer).deploy(...args); await c.waitForDeployment(); return c; };
  const token = await deploy("MockToken"), nft = await deploy("MockNFT"), seaport = await deploy("MockSeaportFull"), wrapper = await deploy("MockVRFWrapper");
  const factory = await deploy("RaffleVaultFactory", await nft.getAddress(), await seaport.getAddress(), await wrapper.getAddress());
  await tx(deployer.sendTransaction({ to: PORTAL, value: bnb("1") }));
  const data = AbiCoder.defaultAbiCoder().encode(["address", "uint256", "uint256", "uint256"], [DEV, bnb("1"), bnb("0.05"), bnb("0.005")]);
  const receipt = await tx(factory.connect(await provider.getSigner(PORTAL)).newVault(await token.getAddress(), ZeroAddress, operator.address, data));
  const vaultAddress = receipt.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "VaultCreated").args.vault;
  const vault = new Contract(vaultAddress, load("RaffleVault").abi, deployer);
  await tx(deployer.sendTransaction({ to: vaultAddress, value: bnb("1") })); // tax: 0.9 to the pool, 0.1 to the developer
  for (let id = 1; id <= 6; id++) await tx(nft.mint(seller.address, id));
  await tx(nft.connect(seller).setApprovalForAll(await seaport.getAddress(), true));
  const seaportAddress = await seaport.getAddress(), nftAddress = await nft.getAddress();

  const parameters = (id, price) => ({
    offerer: seller.address, zone: ZeroAddress,
    offer: [{ itemType: 2, token: nftAddress, identifierOrCriteria: String(id), startAmount: "1", endAmount: "1" }],
    consideration: [{ itemType: 0, token: ZeroAddress, identifierOrCriteria: "0", startAmount: String(price), endAmount: String(price), recipient: seller.address }],
    orderType: 0, startTime: "0", endTime: "99999999999", zoneHash: ZeroHash, salt: String(id), conduitKey: ZeroHash, totalOriginalConsiderationItems: 1,
  });
  const hash = (id) => "0x" + String(id).padStart(64, "0");
  api = http.createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.headers["x-api-key"] !== "test-key") return send(401, { errors: ["bad key"] });
    if (market.down) return send(500, { errors: ["internal error"] });
    if (req.method === "GET" && req.url.includes("/listings/collection/")) {
      return send(200, { listings: [...market.listings].map(([id, price]) => ({
        order_hash: hash(id), chain: "bsc", type: "basic", protocol_address: seaportAddress,
        price: { current: { currency: "BNB", decimals: 18, value: String(price) } },
        protocol_data: { parameters: parameters(id, price), signature: "0x" },
      })) });
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const asked = JSON.parse(body);
    const id = Number(BigInt(asked.listing.hash));
    if (asked.fulfiller.address !== vaultAddress) return send(400, { errors: ["unexpected fulfiller"] });
    if (market.gone.has(id) || !market.listings.has(id)) return send(409, { errors: ["The order is no longer available"] });
    const price = market.listings.get(id);
    send(200, { protocol: "seaport1.6", fulfillment_data: { orders: [], transaction: {
      function: "fulfillOrder(((address,address,(uint8,address,uint256,uint256,uint256)[],(uint8,address,uint256,uint256,uint256,address)[],uint8,uint256,uint256,bytes32,uint256,bytes32,uint256),bytes),bytes32)",
      chain: 56, to: market.wrongTo ? rival.address : seaportAddress, value: String(market.inflate ? price * 2n : price),
      input_data: { order: { parameters: parameters(id, price), signature: "0x" }, fulfillerConduitKey: ZeroHash },
    } } });
  });
  await new Promise((resolve) => api.listen(8602, resolve));

  const bot = (change = {}) => makeBot({ wallet: operator, vaultAddress, api: "http://127.0.0.1:8602", apiKey: "test-key", chain: "bsc", slug: "test", dryRun: false, ...change });
  const state = async () => ({ balance: await provider.getBalance(vaultAddress), bought: (await vault.recentPurchases(20)).map((p) => p.tokenId).reverse(), cap: await vault.maxPriceWei() });
  s = { vault, vaultAddress, nft, seaport, seller, rival, operator, bot, state, parameters };
});
after(async () => { api?.close(); await chain?.close(); });

test("a key that is not the vault's operator is refused at startup", async () => {
  await assert.rejects(s.bot({ wallet: s.rival }).checkOperator(), /operator is/);
  await s.bot().checkOperator();
});

test("dry run reports the cheapest listing and sends nothing", async () => {
  market.listings = new Map([[1, bnb("0.10")], [2, bnb("0.11")], [3, bnb("0.12")]]);
  const before = await s.state();
  const r = await s.bot({ dryRun: true }).tick();
  assert.deepEqual([r.action, r.tokenId, r.valueWei], ["dry-run", 1n, bnb("0.10")]);
  assert.deepEqual(await s.state(), before);
});

test("someone else buys the cheapest NFT first: nothing is lost and the next cheapest is bought", async () => {
  // a rival fills order #1 on the marketplace; OpenSea still lists it for a while
  await tx(s.seaport.connect(s.rival).fulfillOrder({ parameters: s.parameters(1, bnb("0.10")), signature: "0x" }, ZeroHash, { value: bnb("0.10") }));
  const before = await s.state();
  const r = await s.bot().tick();
  assert.equal(r.action, "bought");
  assert.equal(r.tokenId, 2n);
  assert.deepEqual(r.skipped.map((x) => x.tokenId), [1n]);
  const now = await s.state();
  assert.equal(before.balance - now.balance, bnb("0.11")); // paid for #2 only
  assert.deepEqual(now.bought, [2n]);
  assert.equal(await s.nft.ownerOf(2), s.vaultAddress);
  assert.equal(now.cap, bnb("0.1155")); // the cap was 0.05: raised to the price paid + 5%
  market.listings.delete(1); market.listings.delete(2);
});

test("OpenSea says the listing is gone (cancelled or sold): skip it, buy the next", async () => {
  market.listings.set(4, bnb("0.13"));
  market.gone.add(3);
  const r = await s.bot().tick();
  assert.deepEqual([r.action, r.tokenId, r.skipped.map((x) => x.tokenId)], ["bought", 4n, [3n]]);
  assert.deepEqual((await s.state()).bought, [2n, 4n]);
  market.gone.clear(); market.listings.delete(4);
});

test("a purchase that would take the money without delivering the NFT is never sent", async () => {
  await tx(s.seaport.setCheat(true));
  const before = await s.state();
  const nonce = await s.operator.getNonce();
  const r = await s.bot().tick();
  assert.equal(r.action, "failed");
  assert.match(r.skipped[0].reason, /NotDelivered/);
  assert.equal((await s.state()).balance, before.balance);
  assert.equal(await s.operator.getNonce(), nonce); // no transaction at all, so no gas either
  await tx(s.seaport.setCheat(false));
});

test("answers that do not add up are refused: wrong contract, or a price above the listing", async () => {
  const before = await s.state();
  market.wrongTo = true;
  assert.match((await s.bot().tick()).skipped[0].reason, /only pays/);
  market.wrongTo = false; market.inflate = true;
  assert.match((await s.bot().tick()).skipped[0].reason, /listing said/);
  market.inflate = false;
  assert.deepEqual(await s.state(), before);
});

test("OpenSea being down is an error for this check only; the next check works", async () => {
  const before = await s.state();
  market.down = true;
  await assert.rejects(s.bot().tick(), /answered 500/);
  assert.deepEqual(await s.state(), before);
  market.down = false;
  const r = await s.bot().tick();
  assert.equal(r.tokenId, 3n, JSON.stringify(r, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
});

test("it waits when the pool cannot pay the floor, respects the ceiling, and idles with nothing listed", async () => {
  market.listings = new Map([[5, bnb("0.9")]]);
  assert.equal((await s.bot().tick()).action, "saving");
  market.listings = new Map([[5, bnb("0.2")], [6, bnb("0.3")]]);
  assert.equal((await s.bot({ ceilingWei: bnb("0.15") }).tick()).action, "ceiling");
  market.listings = new Map();
  assert.equal((await s.bot().tick()).action, "none");
  assert.deepEqual((await s.state()).bought, [2n, 4n, 3n]);
});
