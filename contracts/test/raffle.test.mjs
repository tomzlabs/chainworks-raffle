import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ganache from "ganache";
import { AbiCoder, BrowserProvider, ContractFactory, Contract, ZeroHash, getAddress, id, parseEther, concat } from "ethers";
import { buildSnapshot } from "../scripts/snapshot.mjs";

const load = (name) => JSON.parse(readFileSync(new URL(`../build/${name}.json`, import.meta.url), "utf8"));
const PORTAL = "0x027e3704fC5C16522e9393d04C60A3ac5c0d775f"; // Flap VaultPortal, BNB testnet
const GUARDIAN = "0x76Fa8C526f8Bc27ba6958B76DeEf92a0dbE46950"; // Flap guardian, BNB testnet
const ZERO = "0x0000000000000000000000000000000000000000";
const DEV = getAddress("0x37953E3F9775e20BA227a8f22C876b7cCEE20c52"); // developer payout address; getAddress checks the checksum
const eth = ganache.provider({
  logging: { quiet: true },
  chain: { chainId: 97, hardfork: "merge" },
  wallet: { unlockedAccounts: [PORTAL, GUARDIAN], totalAccounts: 8 },
});
const provider = new BrowserProvider(eth, undefined, { cacheTimeout: -1 });
const coder = AbiCoder.defaultAbiCoder();
const MIN = parseEther("1");
const CAP = parseEther("0.2");
const FEE_CAP = parseEther("0.005");
const REVIEW = 30 * 60, STALE = 3600, CLAIM = 3 * 86400, WRAPPER_DELAY = 7 * 86400;
const orderCall = (tokenId, selector = "0xb3a34c4c") => concat([selector, coder.encode(["uint256"], [tokenId])]);
const Stage = { Idle: 0n, Review: 1n, Randomness: 2n, Claim: 3n, Won: 4n, Voided: 5n, Expired: 6n };
const DATA = ["address", "uint256", "uint256", "uint256"];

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

async function setup({ prizes = 1 } = {}) {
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
  const vaultData = coder.encode(DATA, [DEV, MIN, CAP, FEE_CAP]);
  const receipt = await tx(factory.connect(portal).newVault(await token.getAddress(), ZERO, await operator.getAddress(), vaultData));
  const created = receipt.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "VaultCreated");
  const vault = new Contract(created.args.vault, load("RaffleVault").abi, deployer);
  iface = new Contract(created.args.vault, [...load("RaffleVault").abi, ...load("RaffleVaultFactory").abi.filter((f) => f.type === "error")], deployer).interface;
  const addr = await Promise.all(users.map((u) => u.getAddress()));
  await tx(deployer.sendTransaction({ to: created.args.vault, value: parseEther("1") })); // tax revenue
  const sellerAddr = await seller.getAddress();
  for (let tokenId = 1; tokenId <= 8; tokenId++) {
    await tx(nft.mint(sellerAddr, tokenId));
    await tx(seaport.connect(seller).list(tokenId, parseEther("0.1")));
  }
  await tx(nft.connect(seller).setApprovalForAll(await seaport.getAddress(), true));
  // prizes beyond what a test buys are donated straight to the vault
  for (let tokenId = 1; tokenId <= prizes; tokenId++) {
    await tx(nft.connect(seller).transferFrom(sellerAddr, created.args.vault, tokenId));
    await tx(vault.addPrize(tokenId));
  }
  const op = vault.connect(operator);
  const commit = async (snapshot) => tx(op.commitSnapshot((await provider.getBlockNumber()) - 1, snapshot.root, snapshot.totalWeight, "ipfs://snapshot"));
  return { token, nft, seaport, wrapper, factory, vault, op, portal, guardian, deployer, operator, seller, sellerAddr, users, addr, vaultData, commit };
}

test("Seaport selectors and VRF extra-args tag match the real ABIs", () => {
  const order = "(address,address,(uint8,address,uint256,uint256,uint256)[],(uint8,address,uint256,uint256,uint256,address)[],uint8,uint256,uint256,bytes32,uint256,bytes32,uint256)";
  const sel = (sig) => id(sig).slice(0, 10);
  assert.equal(sel(`fulfillOrder((${order},bytes),bytes32)`), "0xb3a34c4c");
  assert.equal(sel(`fulfillAdvancedOrder((${order},uint120,uint120,bytes,bytes),(uint256,uint8,uint256,uint256,bytes32[])[],bytes32,address)`), "0xe7acab24");
  assert.equal(sel("fulfillBasicOrder((address,uint256,uint256,address,address,address,uint256,uint256,uint8,uint256,uint256,bytes32,uint256,bytes32,bytes32,uint256,(uint256,address)[],bytes))"), "0xfb0f3ee1");
  assert.equal(sel("fulfillBasicOrder_efficient_6GL6yc((address,uint256,uint256,address,address,address,uint256,uint256,uint8,uint256,uint256,bytes32,uint256,bytes32,bytes32,uint256,(uint256,address)[],bytes))"), "0x00000000");
});

test("snapshot ranges tile the ticket space and every proof verifies off-chain shape", () => {
  const holders = Array.from({ length: 7 }, (_, i) => ({ holder: "0x" + (i + 1).toString(16).padStart(40, "0"), weight: BigInt((i + 1) * 10) }));
  const snap = buildSnapshot(holders);
  assert.equal(snap.totalWeight, 280n);
  let cursor = 0n;
  for (const e of snap.entries) { assert.equal(e.start, cursor); cursor += e.weight; }
  assert.equal(snap.winnerOf(0n).start, 0n);
  assert.equal(snap.winnerOf(279n), snap.entries.at(-1));
  assert.equal(snap.winnerOf(280n), undefined);
  // splitting one balance over two wallets keeps the same number of tickets
  const split = buildSnapshot([...holders.slice(0, 6), { holder: "0x" + "a".repeat(40), weight: 30n }, { holder: "0x" + "b".repeat(40), weight: 40n }]);
  assert.equal(split.totalWeight, snap.totalWeight);
  assert.throws(() => buildSnapshot([holders[0], holders[0]]), /duplicate/);
});

test("only the Flap portal can create a vault, with sane parameters", async () => {
  const s = await setup();
  const t = await s.token.getAddress();
  await reverts(s.factory.newVault(t, ZERO, s.addr[0], s.vaultData), "OnlyVaultPortal");
  await reverts(s.factory.connect(s.portal).newVault(t, t, s.addr[0], s.vaultData), "UnsupportedQuoteToken");
  await reverts(s.factory.connect(s.portal).newVault(t, ZERO, s.addr[0], "0x1234"), "BadVaultData");
  await reverts(s.factory.connect(s.portal).newVault(t, ZERO, s.addr[0], coder.encode(DATA, [DEV, MIN, CAP, 0])), "BadVaultData");
  await reverts(s.factory.connect(s.portal).newVault(t, ZERO, s.addr[0], coder.encode(DATA, [ZERO, MIN, CAP, FEE_CAP])), "BadVaultData");
  assert.equal(await s.vault.developer(), DEV);
  assert.equal(await s.vault.operator(), await s.operator.getAddress());
  assert.equal(await s.vault.guardian(), GUARDIAN);
  assert.equal(await s.vault.minHolding(), MIN);
  assert.equal(await s.vault.maxPriceWei(), CAP);
  assert.equal(await s.vault.maxDrawFeeWei(), FEE_CAP);
  assert.equal(await s.factory.isQuoteTokenSupported(ZERO), true);
  assert.equal((await s.factory.vaultDataSchema()).fields.length, 4);
  assert.equal((await s.vault.vaultUISchema()).methods.length, 2);
  assert.match(await s.vault.description(), /10% goes to the developer\. Rounds won: 0, prizes waiting: 1/);
});

test("the vault's only state-changing functions are the expected ones", async () => {
  const writes = load("RaffleVault").abi.filter((f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability)).map((f) => f.name).sort();
  assert.deepEqual(writes, ["addPrize", "applyVrfWrapper", "buy", "claim", "commitSnapshot", "draw", "expireRound", "payDeveloper", "proposeVrfWrapper", "rawFulfillRandomWords", "setDeveloper", "setMaxDrawFee", "setMaxPrice", "setOperator", "voidSnapshot"]);
});

test("buy: restricted, capped, keeps a fee reserve, and must end with the NFT in the vault", async () => {
  const s = await setup({ prizes: 0 });
  const vaultAddr = await s.vault.getAddress();
  const price = parseEther("0.1");
  await reverts(s.vault.connect(s.users[0]).buy(1, price, orderCall(1)), "NotAuthorized");
  await reverts(s.op.buy(1, CAP + 1n, orderCall(1)), "PriceTooHigh");
  await reverts(s.op.buy(1, price, orderCall(1, "0xa9059cbb")), "BadSeaportCall");
  await reverts(s.op.buy(1, price, "0x"), "BadSeaportCall");
  await tx(s.seaport.setCheat(true)); // marketplace takes the money but delivers nothing
  await reverts(s.op.buy(1, price, orderCall(1)), "NotDelivered");
  assert.equal(await provider.getBalance(vaultAddr), parseEther("1"));
  await tx(s.seaport.setCheat(false));
  await reverts(s.op.buy(1, price, orderCall(2)), "NotDelivered"); // order for another token

  await tx(s.op.buy(1, price, orderCall(1)));
  assert.equal(await s.nft.ownerOf(1), vaultAddr);
  assert.deepEqual([...(await s.vault.prizes())], [1n]);
  await reverts(s.op.buy(1, price, orderCall(1)), "AlreadyOwned");
  // overpaying: the refund returns and only the real cost is recorded
  await tx(s.op.buy(2, parseEther("0.15"), orderCall(2)));
  assert.equal(await provider.getBalance(vaultAddr), parseEther("0.8"));
  assert.equal(await s.vault.totalSpentWei(), parseEther("0.2"));
  // the last BNB needed for a draw cannot be spent on a purchase
  await tx(s.op.setMaxPrice(parseEther("1")));
  await reverts(s.op.buy(3, parseEther("0.8"), orderCall(3)), "ReserveNeeded");
  const bought = await s.vault.recentPurchases(10); // newest first
  assert.deepEqual(bought.map((b) => [b.tokenId, b.paidWei]), [[2n, price], [1n, price]]);
  assert.ok(bought[0].timestamp > 0n);
  // guardian has the same access; strangers do not
  await tx(s.vault.connect(s.guardian).buy(3, price, orderCall(3)));
  await reverts(s.vault.connect(s.users[0]).setMaxPrice(1), "NotAuthorized");
  await reverts(s.vault.connect(s.users[0]).setMaxDrawFee(1), "NotAuthorized");
  await reverts(s.vault.connect(s.users[0]).setOperator(s.addr[0]), "NotAuthorized");
});

test("a round: snapshot, review period, VRF ticket, proof, NFT to the holder", async () => {
  const s = await setup();
  const snap = buildSnapshot([{ holder: s.addr[0], weight: 100n }, { holder: s.addr[1], weight: 300n }, { holder: s.addr[2], weight: 600n }]);
  const block = await provider.getBlockNumber();
  await reverts(s.vault.connect(s.users[0]).commitSnapshot(block - 1, snap.root, snap.totalWeight, ""), "NotAuthorized");
  await reverts(s.op.commitSnapshot(block + 50, snap.root, snap.totalWeight, ""), "BadSnapshot");
  await reverts(s.op.commitSnapshot(block - 1, ZeroHash, snap.totalWeight, ""), "BadSnapshot");
  await reverts(s.op.commitSnapshot(block - 1, snap.root, 0, ""), "BadSnapshot");
  await reverts(s.vault.draw(), "WrongStage");
  await s.commit(snap);
  assert.equal((await s.vault.currentRound()).stage, Stage.Review);
  assert.equal((await s.vault.prizes()).length, 0); // the prize is in play
  await reverts(s.commit(snap), "WrongStage");
  await reverts(s.vault.draw(), "TooEarly");
  await skip(REVIEW);
  const before = await provider.getBalance(await s.vault.getAddress());
  await tx(s.vault.connect(s.users[3]).draw()); // anyone can start it
  assert.equal(before - (await provider.getBalance(await s.vault.getAddress())), parseEther("0.001"));
  assert.equal(await s.wrapper.lastExtraArgs(), id("VRF ExtraArgsV1").slice(0, 10) + "1".padStart(64, "0"));
  await reverts(s.op.voidSnapshot(), "WrongStage"); // no backing out once randomness is on its way
  await reverts(s.vault.rawFulfillRandomWords(1, [5]), "NotAuthorized");

  const word = 123456789n * 1000n + 250n; // 250 mod 1000: ticket 250
  await tx(s.wrapper.fulfill(1, word));
  const round = await s.vault.currentRound();
  assert.equal(round.stage, Stage.Claim);
  assert.equal(round.winningTicket, 250n);
  const winner = snap.winnerOf(250n);
  const loser = snap.entries.find((e) => e !== winner);
  await reverts(s.vault.claim(loser.holder, loser.start, loser.weight, loser.proof), "NotWinner");
  // a made-up range that happens to cover the ticket fails the Merkle check
  await reverts(s.vault.claim(s.addr[3], 0, 1000, winner.proof), "BadProof");
  await reverts(s.vault.claim(winner.holder, winner.start, winner.weight + 1n, winner.proof), "BadProof");
  await tx(s.vault.connect(s.users[3]).claim(winner.holder, winner.start, winner.weight, winner.proof)); // submitted by a third party
  assert.equal(await s.nft.ownerOf(1), winner.holder);
  const [result] = await s.vault.recentRounds(10);
  assert.equal(result.stage, Stage.Won);
  assert.equal(result.winner, winner.holder);
  assert.equal(result.tokenId, 1n);
  assert.equal(result.winningTicket, 250n);
  assert.equal((await s.vault.currentRound()).stage, Stage.Idle);
  assert.equal(await s.vault.isPrize(1), false);
  await reverts(s.vault.claim(winner.holder, winner.start, winner.weight, winner.proof), "WrongStage");
  await tx(s.wrapper.fulfill(1, word)); // replay is ignored
  assert.equal(await s.vault.wonCount(), 1n);
  assert.equal(await s.vault.roundCount(), 1n);
});

test("odds follow balance: each ticket lands in exactly the range that owns it", async () => {
  const s = await setup({ prizes: 5 });
  // ranges in address order: [0,100) [100,400) [400,1000)
  const sorted = s.addr.slice(0, 3).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const snap = buildSnapshot([{ holder: sorted[0], weight: 100n }, { holder: sorted[1], weight: 300n }, { holder: sorted[2], weight: 600n }]);
  let request = 0;
  for (const ticket of [0n, 99n, 100n, 399n, 999n]) {
    await s.commit(snap);
    await skip(REVIEW);
    await tx(s.vault.draw());
    await tx(s.wrapper.fulfill(++request, 7000n + ticket));
    const e = snap.winnerOf(ticket);
    await tx(s.vault.claim(e.holder, e.start, e.weight, e.proof));
  }
  const winners = (await s.vault.recentRounds(10)).map((r) => r.winner).reverse();
  assert.deepEqual(winners, [sorted[0], sorted[0], sorted[1], sorted[1], sorted[2]]);
});

test("a wrong snapshot can be withdrawn during review, and the prize goes back", async () => {
  const s = await setup();
  const snap = buildSnapshot([{ holder: s.addr[0], weight: 5n }]);
  await reverts(s.op.voidSnapshot(), "WrongStage");
  await s.commit(snap);
  await reverts(s.vault.connect(s.users[0]).voidSnapshot(), "NotAuthorized");
  await tx(s.vault.connect(s.guardian).voidSnapshot());
  assert.equal((await s.vault.currentRound()).stage, Stage.Idle);
  assert.deepEqual([...(await s.vault.prizes())], [1n]);
  await s.commit(snap); // a corrected snapshot can follow
  assert.equal(await s.vault.roundCount(), 2n);
});

test("the randomness fee is capped, and an unanswered request can be repeated", async () => {
  const s = await setup();
  const snap = buildSnapshot([{ holder: s.addr[0], weight: 5n }]);
  await s.commit(snap);
  await skip(REVIEW);
  await tx(s.wrapper.setFee(FEE_CAP + 1n)); // e.g. someone calling with an inflated gas price
  await reverts(s.vault.draw(), "FeeTooHigh");
  await tx(s.wrapper.setFee(parseEther("0.001")));
  await tx(s.vault.draw());
  await reverts(s.vault.draw(), "TooEarly");
  await skip(STALE);
  await tx(s.vault.draw()); // second request
  await tx(s.wrapper.fulfill(1, 3)); // the first request answers late: ignored
  assert.equal((await s.vault.currentRound()).stage, Stage.Randomness);
  await tx(s.wrapper.fulfill(2, 3));
  assert.equal((await s.vault.currentRound()).winningTicket, 3n);
  const e = snap.winnerOf(3n);
  await tx(s.vault.claim(e.holder, e.start, e.weight, e.proof));
  assert.equal(await s.nft.ownerOf(1), s.addr[0]);
});

test("an unclaimed round expires after the claim window and the prize is raffled again", async () => {
  const s = await setup();
  const snap = buildSnapshot([{ holder: s.addr[0], weight: 5n }]);
  await s.commit(snap);
  await skip(REVIEW);
  await reverts(s.vault.expireRound(), "WrongStage");
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(1, 1));
  await reverts(s.vault.expireRound(), "TooEarly");
  await skip(CLAIM);
  await tx(s.vault.connect(s.users[2]).expireRound());
  assert.deepEqual([...(await s.vault.prizes())], [1n]);
  assert.equal(await s.vault.isPrize(1), true);
  await s.commit(snap);
  await skip(REVIEW);
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(2, 4));
  const e = snap.winnerOf(4n);
  await tx(s.vault.claim(e.holder, e.start, e.weight, e.proof));
  assert.equal(await s.nft.ownerOf(1), s.addr[0]);
});

test("a failing NFT transfer leaves the round claimable instead of losing the prize", async () => {
  const s = await setup();
  const snap = buildSnapshot([{ holder: s.addr[0], weight: 5n }]);
  await s.commit(snap);
  await skip(REVIEW);
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(1, 0));
  const e = snap.winnerOf(0n);
  await tx(s.nft.setFrozen(true));
  await assert.rejects(s.vault.claim(e.holder, e.start, e.weight, e.proof));
  assert.equal((await s.vault.currentRound()).stage, Stage.Claim);
  await tx(s.nft.setFrozen(false));
  await tx(s.vault.claim(e.holder, e.start, e.weight, e.proof));
  assert.equal(await s.nft.ownerOf(1), s.addr[0]);
});

test("the VRF wrapper can only be replaced after a public 7-day wait, never mid-request", async () => {
  const s = await setup();
  const next = await (async () => { const a = load("MockVRFWrapper"); const c = await new ContractFactory(a.abi, a.bytecode, s.deployer).deploy(); await c.waitForDeployment(); return c; })();
  const nextAddr = await next.getAddress();
  await reverts(s.vault.connect(s.users[0]).proposeVrfWrapper(nextAddr), "NotAuthorized");
  await reverts(s.op.applyVrfWrapper(), "WrongStage"); // nothing proposed
  await tx(s.op.proposeVrfWrapper(nextAddr));
  await reverts(s.op.applyVrfWrapper(), "TooEarly");
  await skip(WRAPPER_DELAY);
  const snap = buildSnapshot([{ holder: s.addr[0], weight: 5n }]);
  await s.commit(snap);
  await skip(REVIEW);
  await tx(s.vault.draw());
  await reverts(s.op.applyVrfWrapper(), "WrongStage"); // a request is out with the old wrapper
  await tx(s.wrapper.fulfill(1, 2));
  await tx(s.op.applyVrfWrapper());
  assert.equal(await s.vault.vrfWrapper(), nextAddr);
  await reverts(s.vault.connect(s.deployer).rawFulfillRandomWords(1, [1]), "NotAuthorized");
});

test("an NFT sent straight to the vault can be added as a prize once", async () => {
  const s = await setup({ prizes: 0 });
  await reverts(s.vault.addPrize(1), "NotInVault");
  await tx(s.nft.connect(s.seller).transferFrom(s.sellerAddr, await s.vault.getAddress(), 1));
  await tx(s.vault.connect(s.users[0]).addPrize(1));
  await reverts(s.vault.addPrize(1), "AlreadyPrize");
  await s.commit(buildSnapshot([{ holder: s.addr[0], weight: 5n }]));
  await reverts(s.vault.addPrize(1), "AlreadyPrize"); // still the vault's, but already in play
  assert.equal((await s.vault.prizes()).length, 0);
});

test("a tenth of the income is the developer's: set aside, never spent, paid out on request", async () => {
  const s = await setup({ prizes: 0 }); // the vault has received 1 BNB
  const vaultAddr = await s.vault.getAddress();
  const bnb = parseEther;
  const fin = async () => { const f = await s.vault.finances(); return [f.receivedWei, f.developerOwedWei, f.developerPaidWei_, f.spentWei, f.poolWei]; };
  assert.deepEqual(await fin(), [bnb("1"), bnb("0.1"), 0n, 0n, bnb("0.9")]);
  assert.equal((await s.vault.summary()).balanceWei, bnb("0.9"));
  const devBefore = await provider.getBalance(DEV);
  await tx(s.vault.connect(s.users[0]).payDeveloper()); // anyone can trigger it; the money only goes to the developer
  assert.equal((await provider.getBalance(DEV)) - devBefore, bnb("0.1"));
  await reverts(s.vault.payDeveloper(), "NothingOwed");
  // an overpaid purchase: the 0.05 refund coming back is not income
  await tx(s.op.buy(1, bnb("0.15"), orderCall(1)));
  assert.deepEqual(await fin(), [bnb("1"), 0n, bnb("0.1"), bnb("0.1"), bnb("0.8")]);
  // more tax arrives
  await tx(s.deployer.sendTransaction({ to: vaultAddr, value: bnb("0.5") }));
  assert.deepEqual(await fin(), [bnb("1.5"), bnb("0.05"), bnb("0.1"), bnb("0.1"), bnb("1.25")]);
  // a purchase cannot reach into the developer's share (or the draw-fee reserve)
  await tx(s.op.setMaxPrice(bnb("2")));
  await tx(s.seaport.connect(s.seller).list(2, bnb("1.25")));
  await reverts(s.op.buy(2, bnb("1.25"), orderCall(2)), "ReserveNeeded");
  // neither can a draw fee
  await tx(s.seaport.connect(s.seller).list(2, bnb("1.245")));
  await tx(s.op.buy(2, bnb("1.245"), orderCall(2))); // pool is now exactly the 0.005 reserve
  await tx(s.op.setMaxDrawFee(bnb("0.01")));
  await tx(s.wrapper.setFee(bnb("0.006")));
  await s.commit(buildSnapshot([{ holder: s.addr[0], weight: 5n }]));
  await skip(REVIEW);
  await reverts(s.vault.draw(), "FeeUnavailable");
  await tx(s.wrapper.setFee(bnb("0.005")));
  await tx(s.vault.draw());
  assert.equal(await provider.getBalance(vaultAddr), bnb("0.05")); // only the developer's share is left
  // only the developer (or the guardian) can redirect the share
  await reverts(s.op.setDeveloper(s.addr[3]), "NotAuthorized");
  await reverts(s.vault.connect(s.users[0]).setDeveloper(s.addr[3]), "NotAuthorized");
  await tx(s.vault.connect(s.guardian).setDeveloper(s.addr[3]));
  await reverts(s.vault.connect(s.users[3]).setDeveloper(ZERO), "ZeroAddress");
  await tx(s.vault.connect(s.users[3]).setDeveloper(DEV));
  await tx(s.vault.payDeveloper());
  assert.equal((await provider.getBalance(DEV)) - devBefore, bnb("0.15")); // 10% of 1.5
  assert.equal(await s.vault.developerPaidWei(), bnb("0.15"));
  assert.equal(await provider.getBalance(vaultAddr), 0n);
});

test("records: every purchase and every round stays readable, whatever its outcome", async () => {
  const s = await setup({ prizes: 0 });
  const price = parseEther("0.1");
  await tx(s.op.buy(1, price, orderCall(1)));
  await tx(s.op.buy(2, price, orderCall(2)));
  const snap = buildSnapshot([{ holder: s.addr[0], weight: 5n }]);
  await s.commit(snap); // round 1: withdrawn
  await tx(s.op.voidSnapshot());
  await s.commit(snap); // round 2: won
  await skip(REVIEW);
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(1, 3));
  const e = snap.winnerOf(3n);
  await tx(s.vault.claim(e.holder, e.start, e.weight, e.proof));
  await s.commit(snap); // round 3: nobody claims
  await skip(REVIEW);
  await tx(s.vault.draw());
  await tx(s.wrapper.fulfill(2, 4));
  await skip(CLAIM);
  await tx(s.vault.expireRound());
  await s.commit(snap); // round 4: running

  assert.equal(await s.vault.purchaseCount(), 2n);
  assert.deepEqual((await s.vault.recentPurchases(1)).map((b) => b.tokenId), [2n]);
  assert.equal(await s.vault.roundCount(), 4n);
  assert.equal(await s.vault.wonCount(), 1n);
  const rounds = await s.vault.recentRounds(10); // newest first
  assert.deepEqual(rounds.map((r) => r.stage), [Stage.Review, Stage.Expired, Stage.Won, Stage.Voided]);
  assert.deepEqual(rounds.map((r) => r.tokenId), [1n, 1n, 2n, 2n]);
  const won = rounds[2];
  assert.equal(won.winner, s.addr[0]);
  assert.equal(won.winningTicket, 3n);
  assert.equal(won.root, snap.root);
  assert.equal(won.totalWeight, 5n);
  assert.ok(won.snapshotBlock > 0n && won.committedAt > 0n && won.requestedAt >= won.committedAt && won.drawnAt >= won.requestedAt && won.closedAt >= won.drawnAt);
  assert.equal(rounds[1].winner, ZERO);
  assert.equal(rounds[1].winningTicket, 4n);
  assert.ok(rounds[1].closedAt > rounds[1].drawnAt);
  assert.equal(rounds[3].drawnAt, 0n);
  assert.equal((await s.vault.recentRounds(2)).length, 2);
  assert.equal((await s.vault.currentRound()).tokenId, 1n);
});
