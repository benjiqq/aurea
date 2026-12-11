import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

function localOrigin(input) {
  const url = new URL(input);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use a loopback HTTP origin such as http://127.0.0.1:8080.");
  }
  return url.origin;
}

async function request(origin, path, body) {
  let response;
  try {
    response = await fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    throw new Error("Could not confirm the request. Check the node and recent blocks before rerunning the simulation.", { cause: error });
  }
  const data = await response.json();
  return { ok: response.ok, status: response.status, data };
}

async function read(origin, path) {
  const response = await request(origin, path);
  if (!response.ok) throw new Error(response.data.message ?? "Could not read node state.");
  return response.data;
}

async function send(origin, sender, recipient, amount) {
  // A 409 reports a rejected submission. Refresh its nonce before retrying.
  for (let attempt = 0; attempt < 10; attempt++) {
    const account = await read(origin, "/api/accounts/" + sender);
    const response = await request(origin, "/api/transfers", {
      sender, recipient, amount, nonce: account.nonce,
    });
    if (response.ok) return response.data;
    if (response.status !== 409) throw new Error(response.data.message ?? "Transfer rejected.");
    await delay(100);
  }
  throw new Error("The node remained busy after ten attempts. Retry after checking recent blocks.");
}

async function waitForFunds(origin, address, amount) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const account = await read(origin, "/api/accounts/" + address);
    if (BigInt(account.balance) >= BigInt(amount)) return;
    await delay(1000);
  }
  throw new Error("The miner did not earn enough funds within 30 seconds. Check mining and the configured subsidy.");
}

export async function simulateActivity({ url = "http://127.0.0.1:8080", rounds = 3, log = console.log } = {}) {
  const origin = localOrigin(url);
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100) {
    throw new Error("Rounds must be a whole number from 1 to 100.");
  }
  const status = await read(origin, "/api/status");
  if (!status.hybrid || !status.miner_account?.address) throw new Error("Start an Aurea hybrid node before running the simulation.");
  if (BigInt(status.block_subsidy) === 0n && BigInt(status.miner_account.balance) < 9n) {
    throw new Error("The miner needs at least 9 units to fund the users when the block subsidy is zero.");
  }
  const miner = status.miner_account.address;
  const users = [];
  const transfers = [];
  log("Activity on " + origin + " · watch Transfers and Blocks in the React dashboard.");
  for (let index = 0; index < 3; index++) {
    const response = await request(origin, "/api/wallets", {});
    if (!response.ok) throw new Error(response.data.message ?? "Could not create a user wallet.");
    users.push({ name: "User " + (index + 1), address: response.data.address });
    log(users[index].name + " · " + users[index].address);
  }

  for (const user of users) {
    log("Waiting for the miner to have 3 units for " + user.name + "…");
    await waitForFunds(origin, miner, "3");
    const result = await send(origin, miner, user.address, "3");
    transfers.push({ sender: miner, recipient: user.address, amount: "3", ...result });
    log("Miner → " + user.name + " · 3 units · PoW anchor #" + result.height);
  }
  for (let round = 1; round <= rounds; round++) {
    for (let index = 0; index < users.length; index++) {
      const sender = users[index];
      const recipient = users[(index + 1) % users.length];
      const result = await send(origin, sender.address, recipient.address, "1");
      transfers.push({ sender: sender.address, recipient: recipient.address, amount: "1", ...result });
      log("Round " + round + " · " + sender.name + " → " + recipient.name + " · 1 unit · PoW anchor #" + result.height);
    }
  }
  const accounts = [];
  for (const user of [{ name: "Miner", address: miner }, ...users]) {
    const account = await read(origin, "/api/accounts/" + user.address);
    accounts.push({ name: user.name, ...account });
    log(user.name + " · balance " + account.balance + " · nonce " + account.nonce);
  }
  log("Completed " + transfers.length + " transfers. Explorer at " + origin);
  return { origin, accounts, transfers };
}

async function main() {
  const { values } = parseArgs({ options: {
    url: { type: "string", default: "http://127.0.0.1:8080" },
    rounds: { type: "string", default: "3" },
    help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("Usage: ./simulate.sh [--url http://127.0.0.1:8080] [--rounds 3]\nStart ./start_frontend.sh first. Each run funds three new users with 3 units each, then sends 1 unit around the users per round.");
    return;
  }
  await simulateActivity({ url: values.url, rounds: Number(values.rounds) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
