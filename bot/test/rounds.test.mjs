// The round keeper against a local chain: snapshot from real Transfer logs, draw, delivery, developer payout.
// Needs the contract build: (cd ../contracts && npm install && npm run build)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
const ganache = createRequire(new URL("../../contracts/package.json", import.meta.url))("ganache"); // the test chain comes from the contracts workspace
import { AbiCoder, Contract, ContractFactory, JsonRpcProvider, Wallet, ZeroAddress, parseEther } from "ethers";
import { isContractCode, makeRoundBot } from "../rounds.mjs";
import { buildSnapshot } from "../snapshot.mjs";

const load = (name) => JSON.parse(readFileSync(new URL(`../../contracts/build/${name}.json`, import.meta.url), "utf8"));
const PORTAL = "0x027e3704fC5C16522e9393d04C60A3ac5c0d775f";
const DEV = "0x37953E3F9775e20BA227a8f22C876b7cCEE20c52";
const bnb = parseEther;
const tx = async (p) => (await p).wait();
let chain, provider, s;
const mine = async (n = 1) => { for (let i = 0; i < n; i++) await provider.send("evm_mine", []); };
const skip = async (seconds) => { await provider.send("evm_increaseTime", [seconds]); await mine(); };

before(async () => {
  chain = ganache.server({ logging: { quiet: true }, chain: { chainId: 97, hardfork: "merge" }, wallet: { unlockedAccounts: [PORTAL], totalAccounts: 8 } });
  await chain.listen(8611);
  provider = new JsonRpcProvider("http://127.0.0.1:8611", 97, { staticNetwork: true, cacheTimeout: -1 });
  const keys = Object.values(chain.provider.getInitialAccounts()).map((a) => a.secretKey);
  const [deployer, operator, seller, big, small, dust, gone, team] = keys.map((k) => new Wallet(k, provider));
  const deploy = async (name, ...args) => { const a = load(name); const c = await new ContractFactory(a.abi, a.bytecode, deployer).deploy(...args); await c.waitForDeployment(); return c; };
  const token = await deploy("MockToken"), nft = await deploy("MockNFT"), seaport = await deploy("MockSeaport", await nft.getAddress()), wrapper = await deploy("MockVRFWrapper");
  const pool = await deploy("MockNFT"); // any contract: stands in for a liquidity pool holding tokens
  const factory = await deploy("RaffleVaultFactory", await nft.getAddress(), await seaport.getAddress(), await wrapper.getAddress());
  await tx(deployer.sendTransaction({ to: PORTAL, value: bnb("1") }));
  const data = AbiCoder.defaultAbiCoder().encode(["address", "uint256", "uint256", "uint256"], [DEV, bnb("100"), bnb("0.2"), bnb("0.005")]);
  const receipt = await tx(factory.connect(await provider.getSigner(PORTAL)).newVault(await token.getAddress(), ZeroAddress, operator.address, data));
  const vaultAddress = receipt.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((l) => l?.name === "VaultCreated").args.vault;
  const vault = new Contract(vaultAddress, load("RaffleVault").abi, deployer);
  await tx(deployer.sendTransaction({ to: vaultAddress, value: bnb("1") }));

  // holdings: big 6000, small 3000 + 1000 received later, dust 50 (below the minimum of 100),
  // gone sold everything, team 5000 (excluded by address), a pool contract 90000, the vault itself 700
  await tx(token.mint(big.address, bnb("6000")));
  await tx(token.mint(small.address, bnb("3000")));
  await tx(token.mint(dust.address, bnb("50")));
  await tx(token.mint(gone.address, bnb("2000")));
  await tx(token.mint(team.address, bnb("5000")));
  await tx(token.mint(await pool.getAddress(), bnb("90000")));
  await tx(token.mint(vaultAddress, bnb("700")));
  await tx(token.connect(gone).transfer(small.address, bnb("1000")));
  await tx(token.connect(gone).transfer(await pool.getAddress(), bnb("1000")));

  // dust's wallet has an EIP-7702 delegation: 23 bytes of code, but still an ordinary wallet
  await provider.send("evm_setAccountCode", [dust.address, "0xef0100" + "63c0c19a282a1b52b07dd5a65b58948a07dae32b"]);
    for (const id of [1, 2]) { await tx(nft.mint(seller.address, id)); await tx(nft.connect(seller).transferFrom(seller.address, vaultAddress, id)); }
  const dataDir = mkdtempSync(join(tmpdir(), "snapshots-"));
  const published = [];
  const bot = (change = {}) => makeRoundBot({
    wallet: operator, vaultAddress, dataDir, dataUrl: "https://example.test/snapshots", startBlock: 0, exclude: [team.address], confirmations: 2,
    publish: async (file) => { published.push({ file, roundsOnChain: Number(await vault.roundCount()) }); }, ...change,
  });
  s = { vault, vaultAddress, token, nft, wrapper, operator, big, small, dust, gone, team, pool, deployer, dataDir, published, bot };
});
after(async () => { await chain?.close(); });

test("nothing to raffle: the keeper idles", async () => {
  assert.equal((await s.bot().tick()).action, "idle");
  assert.equal(s.published.length, 0);
});

test("the snapshot counts exactly the wallets that hold the minimum, by their balance at the snapshot block", async () => {
  await tx(s.vault.addPrize(1));
  await mine(3);
  const r = await s.bot().tick();
  assert.deepEqual([r.action, r.round, r.holders], ["committed", 1, 2]);
  const file = JSON.parse(readFileSync(join(s.dataDir, "round-1.json"), "utf8"));
  const expected = [[s.big.address, bnb("6000").toString()], [s.small.address, bnb("4000").toString()]].sort((a, b) => (BigInt(a[0]) < BigInt(b[0]) ? -1 : 1));
  assert.deepEqual(file.holders, expected);
  assert.equal(file.totalWeight, bnb("10000").toString());
  assert.deepEqual(file.excludedContracts, [await s.pool.getAddress()]);
  assert.ok(file.excluded.includes(s.team.address) && file.excluded.includes(s.vaultAddress));
  const round = await s.vault.currentRound();
  assert.equal(round.root, file.root);
  assert.equal(round.totalWeight, bnb("10000"));
  assert.equal(Number(round.snapshotBlock), file.block);
  // the file was made public before the vault heard about the snapshot
  assert.ok(s.published[0].file.endsWith("round-1.json"));
  assert.equal(s.published[0].roundsOnChain, 0);
});

test("tokens moved after the snapshot block change nothing in this round", async () => {
  await tx(s.token.connect(s.big).transfer(s.dust.address, bnb("6000"))); // big empties its wallet after the snapshot
  assert.equal((await s.bot().tick()).action, "review");
  await skip(1800);
  assert.equal((await s.bot().tick()).action, "drawn");
  assert.equal((await s.bot().tick()).action, "waiting");
  const file = JSON.parse(readFileSync(join(s.dataDir, "round-1.json"), "utf8"));
  const snapshot = buildSnapshot(file.holders.map(([holder, weight]) => ({ holder, weight: BigInt(weight) })));
  const bigEntry = snapshot.entries.find((e) => e.holder === s.big.address);
  await tx(s.wrapper.fulfill(1, bigEntry.start + 5n)); // a ticket inside big's range
  const r = await s.bot().tick();
  assert.deepEqual([r.action, r.winner, r.tokenId], ["claimed", s.big.address, 1n]);
  assert.equal(await s.nft.ownerOf(1), s.big.address);
  // every step's transaction hash is on record for the page to link to
  const receipts = JSON.parse(readFileSync(join(s.dataDir, "receipts.json"), "utf8"));
  assert.deepEqual(Object.keys(receipts["1"]).sort(), ["claim", "draw", "snapshot", "vrf"]); // vrf: the transaction in which the random number arrived
  assert.equal(receipts["1"].claim, r.hash);
  assert.equal((await provider.getTransactionReceipt(r.hash)).status, 1);
});

test("the next round is a fresh snapshot: new balances, only new blocks scanned", async () => {
  await tx(s.vault.addPrize(2));
  await mine(3);
  const r = await s.bot().tick();
  assert.deepEqual([r.action, r.round, r.holders], ["committed", 2, 2]);
  const file = JSON.parse(readFileSync(join(s.dataDir, "round-2.json"), "utf8"));
  assert.deepEqual(file.holders.map((h) => h[0]).sort(), [s.small.address, s.dust.address].sort()); // dust now holds 6050, big holds 0
  assert.ok(existsSync(join(s.dataDir, "holders.json")));
});

test("a wallet with an EIP-7702 delegation is a wallet, not a contract; a wrong snapshot can be withdrawn in review", async () => {
  assert.equal(isContractCode("0x"), false);
  assert.equal(isContractCode("0xef0100" + "ab".repeat(20)), false);
  assert.equal(isContractCode("0x6080604052"), true);
  assert.equal(isContractCode("0xef0100" + "ab".repeat(21)), true); // not the 23-byte marker
  const file = JSON.parse(readFileSync(join(s.dataDir, "round-2.json"), "utf8"));
  assert.ok(file.holders.some((h) => h[0] === s.dust.address)); // counted although its account has code
  assert.ok(!file.excludedContracts.includes(s.dust.address));
  // withdraw round 2 while it is in review, then a fresh snapshot becomes round 3
  assert.equal(await s.bot().voidRound(1), false); // not the running round
  assert.equal(await s.bot().voidRound(2), true);
  assert.deepEqual([...(await s.vault.prizes())], [2n]);
  await mine(3);
  assert.deepEqual([(await s.bot().tick()).action, Number(await s.vault.roundCount())], ["committed", 3]);
});

test("an unanswered randomness request is repeated after an hour", async () => {
  await skip(1800);
  assert.equal((await s.bot().tick()).action, "drawn");
  await skip(3600);
  assert.equal((await s.bot().tick()).action, "redrawn");
  await tx(s.wrapper.fulfill(3, 1n));
  // a snapshot file that was altered after the commit is refused, not used for delivery
  const path = join(s.dataDir, "round-3.json"), original = readFileSync(path, "utf8");
  const forged = JSON.parse(original);
  forged.holders = [[s.team.address, forged.totalWeight]];
  writeFileSync(path, JSON.stringify(forged));
  await assert.rejects(s.bot().tick(), /does not match the root/);
  writeFileSync(path, original);
  assert.equal((await s.bot().tick()).action, "claimed");
  assert.equal((await s.bot().tick()).action, "idle");
});

test("the developer share is paid out once it passes the threshold, and only the operator key is accepted", async () => {
  const before = await provider.getBalance(DEV);
  assert.deepEqual((await s.bot({ payDeveloperAboveWei: bnb("0.5") }).tick()).done, []); // 0.1 owed: below the threshold
  assert.deepEqual((await s.bot({ payDeveloperAboveWei: bnb("0.05") }).tick()).done, ["paid-developer"]);
  assert.equal((await provider.getBalance(DEV)) - before, bnb("0.1"));
  await assert.rejects(s.bot({ wallet: s.big }).checkOperator(), /operator is/);
});
