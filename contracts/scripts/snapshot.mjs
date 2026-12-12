// Builds the Merkle snapshot the vault's commitSnapshot / claim expect.
// Used by the tests and by the snapshot tooling, so both agree on the format.
import { AbiCoder, getAddress, keccak256 } from "ethers";

const coder = AbiCoder.defaultAbiCoder();
const leafHash = (holder, start, weight) =>
  keccak256(keccak256(coder.encode(["address", "uint256", "uint256"], [holder, start, weight])));
const pairHash = (a, b) => (BigInt(a) <= BigInt(b) ? keccak256(coder.encode(["bytes32", "bytes32"], [a, b])) : keccak256(coder.encode(["bytes32", "bytes32"], [b, a])));

/**
 * @param {{holder: string, weight: bigint}[]} balances holders with a positive weight; one entry per address
 * @returns {{root: string, totalWeight: bigint, entries: {holder: string, start: bigint, weight: bigint, proof: string[]}[], winnerOf: (ticket: bigint) => object}}
 */
export function buildSnapshot(balances) {
  const seen = new Set();
  const rows = balances
    .map((b) => ({ holder: getAddress(b.holder), weight: BigInt(b.weight) }))
    .filter((b) => b.weight > 0n)
    .sort((a, b) => (BigInt(a.holder) < BigInt(b.holder) ? -1 : 1)); // ascending by address: anyone can reproduce the order
  let start = 0n;
  const entries = rows.map((r) => {
    if (seen.has(r.holder)) throw new Error("duplicate holder " + r.holder);
    seen.add(r.holder);
    const entry = { holder: r.holder, start, weight: r.weight, proof: [] };
    start += r.weight;
    return entry;
  });
  if (!entries.length) throw new Error("empty snapshot");

  // layers[0] = leaves; an unpaired node is carried up unchanged
  let layer = entries.map((e) => leafHash(e.holder, e.start, e.weight));
  let positions = entries.map((_, i) => i);
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) next.push(i + 1 < layer.length ? pairHash(layer[i], layer[i + 1]) : layer[i]);
    entries.forEach((e, k) => {
      const i = positions[k];
      const sibling = i % 2 === 0 ? i + 1 : i - 1;
      if (sibling < layer.length) e.proof.push(layer[sibling]);
      positions[k] = Math.floor(i / 2);
    });
    layer = next;
  }
  return {
    root: layer[0],
    totalWeight: start,
    entries,
    winnerOf: (ticket) => entries.find((e) => ticket >= e.start && ticket < e.start + e.weight),
  };
}
