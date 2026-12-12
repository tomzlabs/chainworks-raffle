import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ganache from "ganache";
import { AbiCoder, BrowserProvider, ContractFactory, Contract, id, parseEther, concat } from "ethers";

const load = (name) => JSON.parse(readFileSync(new URL(`../build/${name}.json`, import.meta.url), "utf8"));
const PORTAL = "0x027e3704fC5C16522e9393d04C60A3ac5c0d775f"; // Flap VaultPortal, BNB testnet
const GUARDIAN = "0x76Fa8C526f8Bc27ba6958B76DeEf92a0dbE46950"; // Flap guardian, BNB testnet
const eth = ganache.provider({
  logging: { quiet: true },
  chain: { chainId: 97, hardfork: "merge" },
  wallet: { unlockedAccounts: [PORTAL, GUARDIAN], totalAccounts: 8 },
});
const provider = new BrowserProvider(eth, undefined, { cacheTimeout: -1 });
const coder = AbiCoder.defaultAbiCoder();
const MIN = parseEther("100000");
const CAP = parseEther("0.2");
const FULFILL_ORDER = "0xb3a34c4c";
const orderCall = (tokenId, selector = FULFILL_ORDER) => concat([selector, coder.encode(["uint256"], [tokenId])]);

const tx = async (p) => (await p).wait();
const skip = async (s) => {
  await eth.request({ method: "evm_increaseTime", params: [s] });
  await eth.request({ method: "evm_mine", params: [] });
};
let iface;
const reverts = async (p, name) => {
  await assert.rejects(p, (e) => {
    const hex = [e.data, e.data?.result, e.info?.error?.data, e.info?.error?.data?.result, e.error?.data, e.error?.data?.result]
      .find((v) => typeof v === "string" && v.startsWith("0x"));
    assert.ok(hex, "no revert data: " + e.message);
    assert.equal(iface.parseError(hex)?.name, name);
    return true;
  });
};

async function setup({ holders = 3 } = {}) {
  const signers = await Promise.all([0, 1, 2, 3, 4, 5, 6].map((i) => provider.getSigner(i)));
  const [deployer, operator, seller, ...users] = signers;
  const deploy = async (name, ...args) => {
    const a = load(name);
    const c = await new ContractFactory(a.abi, a.bytecode, deployer).deploy(...args);
    await c.waitForDeployment();
    return c;
  };
  const token = await deploy("MockToken");
  const nft = await deploy("MockNFT");
  const seaport = await deploy("MockSeaport", await nft.getAddress());
  const wrapper = await deploy("MockVRFWrapper");
  const factory = await deploy("RaffleVaultFactory", await nft.getAddress(), await seaport.getAddress(), await wrapper.getAddress());
  for (const who of [PORTAL, GUARDIAN]) await tx(deployer.sendTransaction({ to: who, value: parseEther("1") }));
  const portal = await provider.getSigner(PORTAL);
  const guardian = await provider.getSigner(GUARDIAN);
  const vaultData = coder.encode(["uint256", "uint256"], [MIN, CAP]);
  const receipt = await tx(factory.connect(portal).newVault(await token.getAddress(), "0x0000000000000000000000000000000000000000", await operator.getAddress(), vaultData));
  const created = receipt.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "VaultCreated");
  const vault = new Contract(created.args.vault, load("RaffleVault").abi, deployer);
  iface = new Contract(created.args.vault, [...load("RaffleVault").abi, ...load("RaffleVaultFactory").abi.filter((f) => f.type === "error")], deployer).interface;
  const addr = await Promise.all(users.map((u) => u.getAddress()));
  for (let i = 0; i < holders; i++) await tx(token.mint(addr[i], MIN));
  // tax revenue
  await tx(deployer.sendTransaction({ to: created.args.vault, value: parseEther("1") }));
  // seller lists tokens 1..3 on the mock marketplace
  for (const tokenId of [1, 2, 3]) {
    await tx(nft.mint(await seller.getAddress(), tokenId));
    await tx(seaport.connect(seller).list(tokenId, parseEther("0.1")));
  }
  await tx(nft.connect(seller).setApprovalForAll(await seaport.getAddress(), true));
  return { token, nft, seaport, wrapper, factory, vault, portal, guardian, deployer, operator, seller, users, addr, vaultData };
}

test("Seaport selectors and VRF extra-args tag match the real ABIs", () => {
  const order = "(address,address,(uint8,address,uint256,uint256,uint256)[],(uint8,address,uint256,uint256,uint256,address)[],uint8,uint256,uint256,bytes32,uint256,bytes32,uint256)";
  const sel = (sig) => id(sig).slice(0, 10);
  assert.equal(sel(`fulfillOrder((${order},bytes),bytes32)`), "0xb3a34c4c");
  assert.equal(sel(`fulfillAdvancedOrder((${order},uint120,uint120,bytes,bytes),(uint256,uint8,uint256,uint256,bytes32[])[],bytes32,address)`), "0xe7acab24");
  assert.equal(sel("fulfillBasicOrder((address,uint256,uint256,address,address,address,uint256,uint256,uint8,uint256,uint256,bytes32,uint256,bytes32,bytes32,uint256,(uint256,address)[],bytes))"), "0xfb0f3ee1");
  assert.equal(sel("fulfillBasicOrder_efficient_6GL6yc((address,uint256,uint256,address,address,address,uint256,uint256,uint8,uint256,uint256,bytes32,uint256,bytes32,bytes32,uint256,(uint256,address)[],bytes))"), "0x00000000");
});

test("only the Flap portal can create a vault, with sane parameters", async () => {
  const s = await setup();
  const zero = "0x0000000000000000000000000000000000000000";
  const t = await s.token.getAddress();
  await reverts(s.factory.newVault(t, zero, s.addr[0], s.vaultData), "OnlyVaultPortal");
  await reverts(s.factory.connect(s.portal).newVault(t, t, s.addr[0], s.vaultData), "UnsupportedQuoteToken");
  await reverts(s.factory.connect(s.portal).newVault(t, zero, s.addr[0], "0x1234"), "BadVaultData");
  await reverts(s.factory.connect(s.portal).newVault(t, zero, s.addr[0], coder.encode(["uint256", "uint256"], [0, CAP])), "BadVaultData");
  assert.equal(await s.vault.operator(), await s.operator.getAddress());
  assert.equal(await s.vault.guardian(), GUARDIAN);
  assert.equal(await s.vault.minHolding(), MIN);
  assert.equal(await s.vault.maxPriceWei(), CAP);
  assert.equal(await s.factory.isQuoteTokenSupported(zero), true);
  assert.equal((await s.factory.vaultDataSchema()).fields.length, 2);
  assert.equal((await s.vault.vaultUISchema()).methods.length, 5);
  assert.match(await s.vault.description(), /Rounds settled: 0, prizes waiting: 0/);
});

test("the vault has no way to send BNB out except buying and paying the oracle", async () => {
  const writes = load("RaffleVault").abi.filter((f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability)).map((f) => f.name).sort();
  assert.deepEqual(writes, ["addPrize", "buy", "cancelStaleDraw", "draw", "rawFulfillRandomWords", "register", "setMaxPrice", "setOperator", "unregister"]);
});

test("register needs the threshold, once; unregister leaves", async () => {
  const s = await setup({ holders: 2 });
  await reverts(s.vault.connect(s.users[2]).register(), "BelowThreshold");
  await tx(s.vault.connect(s.users[0]).register());
  await reverts(s.vault.connect(s.users[0]).register(), "AlreadyRegistered");
  await tx(s.vault.connect(s.users[1]).register());
  assert.equal(await s.vault.entrantCount(), 2n);
  await reverts(s.vault.connect(s.users[2]).unregister(), "NotRegistered");
  await tx(s.vault.connect(s.users[0]).unregister());
  assert.equal(await s.vault.isRegistered(s.addr[0]), false);
  assert.equal(await s.vault.isRegistered(s.addr[1]), true);
  assert.equal(await s.vault.entrantCount(), 1n);
});

test("buy: restricted, capped, selector-checked, and must end with the NFT in the vault", async () => {
  const s = await setup();
  const v = s.vault.connect(s.operator);
  const vaultAddr = await s.vault.getAddress();
  const price = parseEther("0.1");
  await reverts(s.vault.connect(s.users[0]).buy(1, price, orderCall(1)), "NotAuthorized");
  await reverts(v.buy(1, CAP + 1n, orderCall(1)), "PriceTooHigh");
  await reverts(v.buy(1, price, orderCall(1, "0xa9059cbb")), "BadSeaportCall");
  await reverts(v.buy(1, price, "0x"), "BadSeaportCall");
  // marketplace takes the money but delivers nothing: whole purchase reverts
  await tx(s.seaport.setCheat(true));
  await reverts(v.buy(1, price, orderCall(1)), "NotDelivered");
  assert.equal(await provider.getBalance(vaultAddr), parseEther("1"));
  await tx(s.seaport.setCheat(false));
  // order for token 2 passed off as token 1
  await reverts(v.buy(1, price, orderCall(2)), "NotDelivered");

  await tx(v.buy(1, price, orderCall(1)));
  assert.equal(await s.nft.ownerOf(1), vaultAddr);
  assert.equal(await provider.getBalance(vaultAddr), parseEther("0.9"));
  assert.equal(await s.vault.totalSpentWei(), price);
  assert.deepEqual([...(await s.vault.prizes())], [1n]);
  await reverts(v.buy(1, price, orderCall(1)), "AlreadyOwned");
  // overpaying: the marketplace refund comes back to the vault
  await tx(v.buy(2, parseEther("0.15"), orderCall(2)));
  assert.equal(await provider.getBalance(vaultAddr), parseEther("0.8"));
  // guardian has the same access and cannot be locked out
  await tx(s.vault.connect(s.guardian).buy(3, price, orderCall(3)));
  await tx(v.setOperator(s.addr[3]));
  await reverts(v.setMaxPrice(1), "NotAuthorized");
  // the cap moves freely in both directions, for operator and guardian only
  const g = s.vault.connect(s.guardian);
  await tx(g.setMaxPrice(parseEther("5")));
  assert.equal(await s.vault.maxPriceWei(), parseEther("5"));
  await tx(g.setMaxPrice(parseEther("0.05")));
  assert.equal(await s.vault.maxPriceWei(), parseEther("0.05"));
  await reverts(s.vault.connect(s.users[0]).setMaxPrice(parseEther("1")), "NotAuthorized");
});

test("draw: VRF picks a registered holder who receives the NFT", async () => {
  const s = await setup();
  const v = s.vault.connect(s.operator);
  await reverts(s.vault.draw(), "NoPrize");
  await tx(v.buy(1, parseEther("0.1"), orderCall(1)));
  await reverts(s.vault.draw(), "NoEntrants");
  for (const u of s.users.slice(0, 3)) await tx(s.vault.connect(u).register());
  const before = await provider.getBalance(await s.vault.getAddress());
  await tx(s.vault.connect(s.users[3]).draw()); // anyone can start it
  assert.equal(before - (await provider.getBalance(await s.vault.getAddress())), parseEther("0.001"));
  assert.equal(await s.wrapper.lastExtraArgs(), id("VRF ExtraArgsV1").slice(0, 10) + "1".padStart(64, "0"));
  await reverts(s.vault.draw(), "DrawPending");
  // the entrant list is frozen while randomness is pending
  await reverts(s.vault.connect(s.users[0]).unregister(), "DrawPending");
  await tx(s.token.mint(s.addr[3], MIN));
  await reverts(s.vault.connect(s.users[3]).register(), "DrawPending");
  await reverts(s.vault.rawFulfillRandomWords(1, [5]), "NotAuthorized");

  await tx(s.wrapper.fulfill(1, 7)); // 7 % 3 = entrant index 1
  assert.equal(await s.nft.ownerOf(1), s.addr[1]);
  const [round] = await s.vault.recentRounds(10);
  assert.equal(round.winner, s.addr[1]);
  assert.equal(round.tokenId, 1n);
  assert.equal((await s.vault.summary()).drawPending, false);
  assert.equal((await s.vault.prizes()).length, 0);
  assert.equal(await s.vault.isRegistered(s.addr[1]), true); // winners stay in
  await tx(s.wrapper.fulfill(1, 7)); // replay is ignored
  assert.equal(await s.vault.roundCount(), 1n);
});

test("holders who sold are dropped at draw time and the next one wins", async () => {
  const s = await setup({ holders: 4 });
  await tx(s.vault.connect(s.operator).buy(1, parseEther("0.1"), orderCall(1)));
  for (const u of s.users.slice(0, 4)) await tx(s.vault.connect(u).register());
  await tx(s.token.burn(s.addr[1], 1)); // just under the threshold
  await tx(s.token.burn(s.addr[3], MIN));
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(1, 1)); // lands on entrant 1, who no longer qualifies
  // entrant 1 is removed, entrant 3 (also unqualified) is swapped in and removed, then entrant 2 wins
  assert.equal(await s.nft.ownerOf(1), s.addr[2]);
  assert.equal(await s.vault.entrantCount(), 2n);
  assert.equal(await s.vault.isRegistered(s.addr[1]), false);
  assert.equal(await s.vault.isRegistered(s.addr[3]), false);
});

test("a draw with nobody eligible is void and the prize stays for the next draw", async () => {
  const s = await setup({ holders: 2 });
  await tx(s.vault.connect(s.operator).buy(1, parseEther("0.1"), orderCall(1)));
  for (const u of s.users.slice(0, 2)) await tx(s.vault.connect(u).register());
  await tx(s.token.burn(s.addr[0], MIN));
  await tx(s.token.burn(s.addr[1], MIN));
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(1, 0));
  assert.equal(await s.nft.ownerOf(1), await s.vault.getAddress());
  assert.deepEqual([...(await s.vault.prizes())], [1n]);
  assert.equal(await s.vault.entrantCount(), 0n);
  assert.equal(await s.vault.roundCount(), 0n);
  // NFT transfer failing in the callback also leaves the prize in place
  await tx(s.token.mint(s.addr[0], MIN));
  await tx(s.vault.connect(s.users[0]).register());
  await tx(s.nft.setFrozen(true));
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(2, 0));
  assert.deepEqual([...(await s.vault.prizes())], [1n]);
  await tx(s.nft.setFrozen(false));
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(3, 0));
  assert.equal(await s.nft.ownerOf(1), s.addr[0]);
});

test("an unanswered draw can be cancelled after an hour; a late answer is ignored", async () => {
  const s = await setup();
  await tx(s.vault.connect(s.operator).buy(1, parseEther("0.1"), orderCall(1)));
  await tx(s.vault.connect(s.users[0]).register());
  await reverts(s.vault.cancelStaleDraw(), "NothingPending");
  await tx(s.vault.draw());
  await reverts(s.vault.cancelStaleDraw(), "NotStale");
  await skip(3601);
  await tx(s.vault.cancelStaleDraw());
  await tx(s.wrapper.fulfill(1, 0));
  assert.equal(await s.nft.ownerOf(1), await s.vault.getAddress());
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(2, 0));
  assert.equal(await s.nft.ownerOf(1), s.addr[0]);
});

test("an NFT sent straight to the vault can be added as a prize once", async () => {
  const s = await setup();
  await reverts(s.vault.addPrize(1), "NotInVault");
  await tx(s.nft.connect(s.seller).transferFrom(await s.seller.getAddress(), await s.vault.getAddress(), 1));
  await tx(s.vault.connect(s.users[0]).addPrize(1));
  await reverts(s.vault.addPrize(1), "AlreadyPrize");
  assert.deepEqual([...(await s.vault.prizes())], [1n]);
});
