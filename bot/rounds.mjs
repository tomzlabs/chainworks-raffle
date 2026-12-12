// The round keeper: takes the holder snapshot, starts the draw, delivers the prize, pays the developer share.
// Every step is something anyone could do or check from public data; this just does it on time.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Contract, formatEther, getAddress, id } from "ethers";
import { buildSnapshot } from "./snapshot.mjs";

const ROUND = "tuple(uint8 stage, uint48 snapshotBlock, uint48 committedAt, uint48 requestedAt, uint48 drawnAt, uint48 closedAt, address winner, bytes32 root, uint256 totalWeight, uint256 tokenId, uint256 requestId, uint256 winningTicket)";
export const VAULT_ABI = [
  `function currentRound() view returns (${ROUND})`,
  "function roundCount() view returns (uint256)",
  "function prizes() view returns (uint256[])",
  "function minHolding() view returns (uint256)",
  "function taxToken() view returns (address)",
  "function operator() view returns (address)",
  "function finances() view returns (uint256 receivedWei, uint256 developerOwedWei, uint256 developerPaidWei, uint256 spentWei, uint256 poolWei)",
  "function commitSnapshot(uint64 snapshotBlock, bytes32 root, uint256 totalWeight, string dataURI)",
  "function draw() returns (uint256)",
  "function claim(address holder, uint256 start, uint256 weight, bytes32[] proof)",
  "function payDeveloper() returns (uint256)",
  "function voidSnapshot()",
  "error NotAuthorized()", "error WrongStage()", "error NoPrize()", "error BadSnapshot()", "error TooEarly()", "error FeeTooHigh()", "error FeeUnavailable()", "error BadProof()", "error NotWinner()", "error NothingOwed()", "error PaymentFailed()",
];
const TOKEN_ABI = ["function balanceOf(address) view returns (uint256)"];
const TRANSFER = id("Transfer(address,address,uint256)");
const TICKET_DRAWN = id("TicketDrawn(uint256,uint256)");
const REVIEW_SECONDS = 1800, STALE_SECONDS = 3600; // the contract's constants
const ALWAYS_EXCLUDED = ["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dEaD"];

/**
 * Is this account code a real contract? An ordinary wallet that has delegated to a smart-account implementation
 * (EIP-7702) carries a 23-byte marker, 0xef0100 followed by the implementation's address. It is still a person's
 * wallet, signs with its own key and can receive an NFT, so it is NOT a contract for the snapshot.
 */
export const isContractCode = (code) => code !== "0x" && !/^0xef0100[0-9a-f]{40}$/i.test(code);

/** One line saying what went wrong, including what the node answered. Never includes keys or signed data. */
export function explain(error) {
  const parts = [error?.revert?.name ?? error?.reason ?? error?.shortMessage ?? error?.message ?? String(error)];
  if (error?.code) parts.push(`[${error.code}]`);
  const method = error?.info?.payload?.method ?? error?.payload?.method;
  if (method) parts.push(`during ${method}`);
  const node = error?.info?.error ?? error?.error;
  if (node) parts.push(`node said: ${JSON.stringify({ code: node.code, message: node.message }).slice(0, 300)}`);
  if (error?.info?.responseStatus) parts.push(`http: ${String(error.info.responseStatus).slice(0, 80)}`);
  return parts.join(" ");
}

/** Every address that ever received the token in (fromBlock, toBlock], added to `known` (a Set of checksummed addresses). */
export async function scanHolders({ provider, token, fromBlock, toBlock, known, chunk = 5000 }) {
  for (let start = fromBlock; start <= toBlock; start += chunk) {
    const end = Math.min(start + chunk - 1, toBlock);
    const logs = await provider.getLogs({ address: token, topics: [TRANSFER], fromBlock: start, toBlock: end });
    for (const log of logs) if (log.topics.length >= 3) known.add(getAddress("0x" + log.topics[2].slice(26)));
  }
  return known;
}

/** Public nodes limit how fast they answer: try a read again a few times, a little later each time. */
export async function patiently(read, tries = 5) {
  for (let attempt = 1; ; attempt++) {
    try { return await read(); } catch (error) {
      if (attempt >= tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
    }
  }
}

/** balanceOf for each holder as of `block`. */
export async function balancesAt({ provider, token, holders, block, batch = 10 }) {
  const contract = new Contract(token, TOKEN_ABI, provider);
  const out = [];
  for (let i = 0; i < holders.length; i += batch) {
    const slice = holders.slice(i, i + batch);
    const values = await Promise.all(slice.map((h) => patiently(() => contract.balanceOf(h, { blockTag: block }))));
    slice.forEach((holder, k) => out.push({ holder, weight: values[k] }));
  }
  return out;
}

/**
 * @param wallet signer of the vault's operator
 * @param dataDir folder for the public snapshot files (round-N.json, holders.json)
 * @param dataUrl public URL of that folder; round-N.json under it is the snapshot's dataURI
 * @param startBlock the token's creation block (first run only; later runs continue from holders.json)
 * @param exclude addresses left out of every snapshot (liquidity pools, lockers, team wallets...)
 * @param excludeContracts also leave out every address that has code (pools, routers, lockers)
 * @param logProvider provider used for everything a snapshot reads (Transfer logs, balances and code at the snapshot block);
 *        it must allow eth_getLogs, which many public nodes refuse. Defaults to the wallet's
 * @param confirmations how many blocks behind the head the snapshot block is taken
 * @param payDeveloperAboveWei pay out the developer share once it reaches this (null = never from here)
 * @param publish async hook called with the snapshot file's path after it is written and before the commit transaction is sent
 */
export function makeRoundBot({ wallet, vaultAddress, dataDir, dataUrl, startBlock, exclude = [], excludeContracts = true, logProvider = null, confirmations = 15, chunk = 5000, payDeveloperAboveWei = null, publish = async () => {}, log = () => {} }) {
  const provider = wallet.provider;
  const vault = new Contract(vaultAddress, VAULT_ABI, wallet);
  const roundFile = (n) => join(dataDir, `round-${n}.json`);
  const holdersFile = join(dataDir, "holders.json");

  async function checkOperator() {
    const [operator, mine] = await Promise.all([vault.operator(), wallet.getAddress()]);
    if (operator.toLowerCase() !== mine.toLowerCase()) throw new Error(`this key is ${mine}, but the vault's operator is ${operator}`);
  }

  async function takeSnapshot(number) {
    const [token, minHolding, head] = await Promise.all([vault.taxToken(), vault.minHolding(), provider.getBlockNumber()]);
    const block = head - confirmations;
    if (block <= 0) throw new Error("chain too short for a snapshot");
    mkdirSync(dataDir, { recursive: true });
    const cache = existsSync(holdersFile) ? JSON.parse(readFileSync(holdersFile, "utf8")) : null;
    if (cache && cache.token.toLowerCase() !== token.toLowerCase()) throw new Error("holders.json belongs to another token");
    if (!cache && !(startBlock >= 0)) throw new Error("TOKEN_START_BLOCK is needed for the first snapshot");
    const known = new Set(cache?.holders ?? []);
    const from = cache ? cache.scannedTo + 1 : startBlock;
    const reads = logProvider ?? provider;
    await patiently(() => scanHolders({ provider: reads, token, fromBlock: from, toBlock: block, known, chunk }));
    const holders = [...known].sort();
    writeFileSync(holdersFile, JSON.stringify({ token, scannedTo: block, holders }));

    const excluded = new Set([...ALWAYS_EXCLUDED, vaultAddress, ...exclude].map((a) => getAddress(a)));
    const balances = (await balancesAt({ provider: reads, token, holders, block })).filter((b) => b.weight >= minHolding && !excluded.has(b.holder));
    let counted = balances;
    const contracts = [];
    if (excludeContracts) {
      counted = [];
      for (const b of balances) {
        if (!isContractCode(await patiently(() => reads.getCode(b.holder, block)))) counted.push(b);
        else contracts.push(b.holder);
      }
    }
    if (counted.length === 0) return null;
    const snapshot = buildSnapshot(counted);
    const file = roundFile(number);
    writeFileSync(file, JSON.stringify({
      round: number, vault: vaultAddress, token, block, minHolding: minHolding.toString(),
      rule: "holders with balanceOf >= minHolding at `block`, sorted by address; each owns tickets [start, start + weight). Left out: the addresses in `excluded`, and contracts (`excludedContracts`). A wallet with an EIP-7702 delegation (code 0xef0100...) is a wallet, not a contract, and is counted.",
      excluded: [...excluded], excludedContracts: contracts,
      root: snapshot.root, totalWeight: snapshot.totalWeight.toString(),
      holders: snapshot.entries.map((e) => [e.holder, e.weight.toString()]),
    }, null, 1));
    return { snapshot, block, file, holders: counted.length };
  }

  // The VRF fee is computed from the transaction's own gas price. A gas estimate or simulation runs with gas price 0,
  // sees a fee of 0 and reverts (FeeUnavailable), so draw() is sent with the gas price and gas limit stated outright.
  async function drawOverrides() {
    const { gasPrice } = await provider.getFeeData();
    if (!gasPrice) throw new Error("the node gave no gas price");
    return { gasPrice, gasLimit: 600000n };
  }

  /** Keep each round's transaction hashes in a public file (receipts.json) so the page can link to them. Never fatal. */
  async function record(round, kind, hash) {
    try {
      const file = join(dataDir, "receipts.json");
      mkdirSync(dataDir, { recursive: true });
      const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      all[round] = { ...(all[round] ?? {}), [kind]: hash };
      writeFileSync(file, JSON.stringify(all, null, 1));
      await publish(file);
    } catch (error) { log(`could not publish the ${kind} transaction hash of round ${round}:`, explain(error)); }
  }

  /** One check. Returns { action, ... }; the actions are listed in the README. */
  async function tick() {
    const [round, count, prizes, fin, latest] = await Promise.all([vault.currentRound(), vault.roundCount(), vault.prizes(), vault.finances(), provider.getBlock("latest")]);
    const now = latest.timestamp, stage = Number(round.stage), number = Number(count);
    const done = [];
    if (payDeveloperAboveWei !== null && fin.developerOwedWei >= payDeveloperAboveWei && fin.developerOwedWei > 0n) {
      try {
        await (await vault.payDeveloper()).wait();
        log(`paid the developer share: ${formatEther(fin.developerOwedWei)} BNB`);
        done.push("paid-developer");
      } catch (error) {
        log("paying the developer share failed, the round goes on:", explain(error)); // a payout problem must not hold up the raffle
      }
    }

    if (stage === 0) {
      if (prizes.length === 0) return { action: "idle", done };
      const taken = await takeSnapshot(number + 1);
      if (!taken) return { action: "no-holders", done };
      await publish(taken.file); // the data is public before the vault is told about it
      const receipt = await (await vault.commitSnapshot(taken.block, taken.snapshot.root, taken.snapshot.totalWeight, `${dataUrl}/round-${number + 1}.json`)).wait();
      await record(number + 1, "snapshot", receipt.hash);
      return { action: "committed", round: number + 1, block: taken.block, holders: taken.holders, done };
    }
    if (stage === 1) {
      const drawAt = Number(round.committedAt) + REVIEW_SECONDS;
      if (now < drawAt) return { action: "review", round: number, secondsLeft: drawAt - now, done };
      await record(number, "draw", (await (await vault.draw(await drawOverrides())).wait()).hash);
      return { action: "drawn", round: number, done };
    }
    if (stage === 2) {
      if (now < Number(round.requestedAt) + STALE_SECONDS) return { action: "waiting", round: number, done };
      await record(number, "draw", (await (await vault.draw(await drawOverrides())).wait()).hash);
      return { action: "redrawn", round: number, done };
    }
    // stage 3: deliver the prize
    const file = roundFile(number);
    if (!existsSync(file)) throw new Error(`round ${number} is waiting for its winner but ${file} is missing`);
    const data = JSON.parse(readFileSync(file, "utf8"));
    const snapshot = buildSnapshot(data.holders.map(([holder, weight]) => ({ holder, weight: BigInt(weight) })));
    if (snapshot.root !== round.root) throw new Error(`${file} does not match the root committed for round ${number}`);
    const winner = snapshot.winnerOf(round.winningTicket);
    const delivered = await (await vault.claim(winner.holder, winner.start, winner.weight, winner.proof)).wait();
    await record(number, "claim", delivered.hash);
    // the transaction in which Chainlink delivered the random number (its VRF proof is checked on chain in that transaction)
    try {
      const reads = logProvider ?? provider, head = await reads.getBlockNumber();
      const logs = await patiently(() => reads.getLogs({ address: vaultAddress, topics: [TICKET_DRAWN, "0x" + number.toString(16).padStart(64, "0")], fromBlock: Math.max(0, head - 4900), toBlock: head }));
      if (logs.length) await record(number, "vrf", logs[logs.length - 1].transactionHash);
    } catch (error) { log(`could not find the randomness transaction of round ${number}:`, explain(error)); }
    return { action: "claimed", round: number, winner: winner.holder, tokenId: round.tokenId, hash: delivered.hash, done };
  }

  /** Withdraw the snapshot of round `number` while it is still in review (for a snapshot found to be wrong). */
  async function voidRound(number) {
    const [round, count] = await Promise.all([vault.currentRound(), vault.roundCount()]);
    if (Number(count) !== number || Number(round.stage) !== 1) return false;
    await record(number, "voided", (await (await vault.voidSnapshot()).wait()).hash);
    return true;
  }

  return { tick, checkOperator, voidRound, vault };
}
