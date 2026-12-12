import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import solc from "solc";

const root = new URL("../src/", import.meta.url);
const sources = {};
const walk = (dir, prefix) => {
  for (const entry of readdirSync(new URL(dir, root), { withFileTypes: true })) {
    if (entry.isDirectory()) walk(`${dir}${entry.name}/`, `${prefix}${entry.name}/`);
    else if (entry.name.endsWith(".sol") && !["IPortal.sol", "IVaultPortal.sol"].includes(entry.name)) // those two need OpenZeppelin and are not imported by the vault
      sources[`${prefix}${entry.name}`] = { content: readFileSync(new URL(`${dir}${entry.name}`, root), "utf8") };
  }
};
walk("./", "");
const input = {
  language: "Solidity",
  sources,
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: "paris",
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
  },
};
const out = JSON.parse(solc.compile(JSON.stringify(input)));
// the exact compiler input, for verifying the deployed contracts on a block explorer ("Solidity (Standard-Json-Input)")
mkdirSync(new URL("../verify/", import.meta.url), { recursive: true });
writeFileSync(new URL("../verify/standard-input.json", import.meta.url), JSON.stringify(input));
for (const e of out.errors ?? []) if (e.severity === "error" || !e.sourceLocation?.file.startsWith("flap/")) console.error(e.formattedMessage);
if ((out.errors ?? []).some((e) => e.severity === "error")) process.exit(1);
mkdirSync(new URL("../build/", import.meta.url), { recursive: true });
for (const [file, names] of [["RaffleVault.sol", ["RaffleVault", "RaffleVaultFactory"]], ["mocks/Mocks.sol", ["MockToken", "MockNFT", "MockSeaport", "MockSeaportFull", "MockVRFWrapper"]], ["test/TestPrizeNFT.sol", ["TestPrizeNFT"]]]) {
  for (const name of names) {
    const c = out.contracts[file][name];
    writeFileSync(new URL(`../build/${name}.json`, import.meta.url), JSON.stringify({ abi: c.abi, bytecode: "0x" + c.evm.bytecode.object }, null, 2));
    console.log(name, c.evm.deployedBytecode.object.length / 2, "bytes");
  }
}

// what the deploy page needs
mkdirSync(new URL("../../web/deploy/", import.meta.url), { recursive: true });
for (const name of ["RaffleVaultFactory", "RaffleVault", "TestPrizeNFT"]) {
  writeFileSync(new URL(`../../web/deploy/${name}.json`, import.meta.url), readFileSync(new URL(`../build/${name}.json`, import.meta.url)));
}
