// Checks the OpenSea API key in .env without ever printing it, or (with "new") fetches a fresh free key and saves it to .env.
//   npm run checkkey   -> says what is wrong with the current key
//   npm run newkey     -> gets an instant free-tier key from OpenSea, writes it into .env, checks it
import { readFileSync, writeFileSync } from "node:fs";

const API = "https://api.opensea.io/api/v2";
const ENV = new URL(".env", import.meta.url);
const slug = process.env.COLLECTION_SLUG || "chainworks-opensea-x-bnb";

async function status(path, key, init = {}) {
  try {
    const response = await fetch(API + path, { ...init, headers: { accept: "application/json", ...(key ? { "x-api-key": key } : {}), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(20000) });
    return `${response.status}${response.ok ? "" : " " + (await response.text()).slice(0, 120)}`;
  } catch (error) { return "network error: " + (error?.message ?? error); }
}

function describe(key) {
  const notes = [`${key.length} characters`];
  if (key !== key.trim()) notes.push("has spaces at the start or end");
  if (/^["'].*["']$/.test(key)) notes.push("is wrapped in quotes");
  if (/\s/.test(key.trim())) notes.push("contains a space or line break in the middle");
  if (key.includes(".")) notes.push("contains dots, so it looks like a login token (JWT), not an API key");
  if (/^[0-9a-f]+$/i.test(key)) notes.push("only hex characters, which is what an API key looks like");
  if (/^\{/.test(key.trim())) notes.push("starts with {, so the whole JSON answer was pasted instead of just the api_key value");
  return notes.join("; ");
}

async function check(key, label) {
  console.log(`${label}: ${describe(key)}`);
  console.log("  read a collection WITH the key:   ", await status(`/collections/${slug}`, key));
  console.log("  read a collection WITHOUT a key:  ", await status(`/collections/${slug}`, null));
  console.log("  cheapest listings WITH the key:   ", await status(`/listings/collection/${slug}/best?limit=1`, key));
}

if (process.argv[2] === "new") {
  const response = await fetch(API + "/auth/keys", { method: "POST", headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) { console.log(`OpenSea refused to issue a key: ${response.status} ${(await response.text()).slice(0, 200)}`); process.exit(1); }
  const issued = await response.json();
  if (!issued.api_key) { console.log("OpenSea's answer had no api_key field:", Object.keys(issued).join(", ")); process.exit(1); }
  const lines = readFileSync(ENV, "utf8").split("\n");
  const at = lines.findIndex((line) => line.startsWith("OPENSEA_API_KEY="));
  if (at === -1) lines.unshift("OPENSEA_API_KEY=" + issued.api_key); else lines[at] = "OPENSEA_API_KEY=" + issued.api_key;
  writeFileSync(ENV, lines.join("\n"));
  console.log(`New key saved to .env. It expires ${issued.expires_at ?? "(no date given)"}; limits: ${JSON.stringify(issued.rate_limits ?? {})}`);
  await check(issued.api_key, "new key");
  console.log("\nTo put the same key into GitHub (Secrets -> OPENSEA_API_KEY -> Update), copy it from the line below.");
  console.log("Do not screenshot or share this line:");
  console.log(issued.api_key);
} else {
  const fromShell = process.env.OPENSEA_API_KEY ?? "";
  const line = readFileSync(ENV, "utf8").split("\n").find((l) => l.startsWith("OPENSEA_API_KEY="));
  const fromFile = line ? line.slice("OPENSEA_API_KEY=".length) : "";
  if (!fromFile) console.log(".env has no OPENSEA_API_KEY value");
  const unquoted = fromFile.trim().replace(/^["'](.*)["']$/, "$1");
  if (fromShell && fromShell !== unquoted) console.log("NOTE: the key the bot actually uses is not the one in .env. A different OPENSEA_API_KEY is already set in this terminal, and that one wins. Open a new terminal window, or run: unset OPENSEA_API_KEY");
  if (fromFile) await check(fromFile, "key in .env");
  if (fromShell && fromShell !== unquoted) await check(fromShell, "key the bot uses");
}
