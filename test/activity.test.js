import assert from "node:assert/strict";
import { test } from "node:test";
import { HybridChain } from "../src/hybrid-chain.js";
import { generateWallet, addressFromPublicKey } from "../src/keys.js";
import { config } from "../src/rights-v0.js";
import { simulateActivity } from "../src/simulate-activity.js";

async function mine(chain, transfer = null) {
  const [parent] = chain.blocks(chain.tip.height, chain.tip.height, 1);
  const block = await chain.mineBlock(transfer, { timestamp: parent.timestamp + config.fallbackDelay });
  return { height: block.height, hash: block.hash, account: transfer && chain.account(transfer.sender) };
}

function mockNode(t, chain, { busyOnce = false, loseResponse = false } = {}) {
  const submissions = [];
  let wallets = 0;
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, "http://127.0.0.1:8080");
    if (url.pathname === "/api/status") return Response.json({ ...chain.status(),
      miner_account: chain.account(addressFromPublicKey(chain.publicKey)) });
    if (url.pathname === "/api/wallets") {
      assert.equal(options.method, "POST");
      wallets++;
      return Response.json(generateWallet(), { status: 201 });
    }
    if (url.pathname.startsWith("/api/accounts/")) {
      return Response.json(chain.account(url.pathname.slice("/api/accounts/".length)));
    }
    assert.equal(url.pathname, "/api/transfers");
    assert.equal(options.headers["Content-Type"], "application/json");
    const transfer = JSON.parse(options.body);
    submissions.push(transfer);
    if (busyOnce && submissions.length === 1) {
      return Response.json({ message: "The node is busy." }, { status: 409 });
    }
    const result = await mine(chain, transfer);
    if (loseResponse) throw new Error("Connection lost after commit");
    return Response.json(result, { status: 201 });
  });
  return { submissions, walletCount: () => wallets };
}

test("activity funds new users from rewards, circulates units, and replays every balance and nonce", async (t) => {
  const chain = new HybridChain(":memory:");
  const follower = new HybridChain(":memory:");
  t.after(() => Promise.all([chain.close(), follower.close()]));
  for (let index = 0; index < 6; index++) await mine(chain);
  const server = mockNode(t, chain);
  const output = [];
  const result = await simulateActivity({ log: (line) => output.push(line) });
  assert.equal(server.walletCount(), 3);
  assert.equal(result.transfers.length, 12);
  assert.equal(server.submissions.length, 12);
  const [miner, ...users] = result.accounts;
  assert.equal(miner.nonce, "3");
  for (const user of users) {
    assert.equal(user.balance, "3");
    assert.equal(user.nonce, "3");
  }
  const minted = BigInt(chain.tip.height + chain.status().hybrid.confirmed_rights);
  assert.equal(BigInt(miner.balance) + users.reduce((sum, user) => sum + BigInt(user.balance), 0n), minted);
  assert.equal(chain.account("01".repeat(20)).balance, "100");
  assert.equal(chain.account("02".repeat(20)).balance, "100");
  assert.ok(output.some((line) => line.includes("Completed 12 transfers")));
  assert.ok(output.every((line) => !line.includes("PRIVATE KEY")));
  async function* branch() { yield chain.blocks(1, chain.tip.height, -1); }
  await follower.adoptBranch(follower.tip, chain.tip, branch());
  for (const account of result.accounts) assert.deepEqual(follower.account(account.address), chain.account(account.address));
});

test("activity retries a rejected busy submission without duplicating the transfer", async (t) => {
  const chain = new HybridChain(":memory:");
  t.after(() => chain.close());
  for (let index = 0; index < 6; index++) await mine(chain);
  const server = mockNode(t, chain, { busyOnce: true });
  const result = await simulateActivity({ rounds: 1, log() {} });
  assert.equal(result.transfers.length, 6);
  assert.equal(server.submissions.length, 7);
  assert.deepEqual(server.submissions[0], server.submissions[1]);
  assert.equal(result.accounts[0].nonce, "3");
  for (const user of result.accounts.slice(1)) assert.equal(user.nonce, "1");
});

test("a lost response after commit stops activity without sending the payment again", async (t) => {
  const chain = new HybridChain(":memory:");
  t.after(() => chain.close());
  for (let index = 0; index < 6; index++) await mine(chain);
  const server = mockNode(t, chain, { loseResponse: true });
  await assert.rejects(simulateActivity({ rounds: 1, log() {} }), /Check the node and recent blocks/);
  assert.equal(server.submissions.length, 1);
  assert.equal(chain.account(server.submissions[0].recipient).balance, "3");
  assert.equal(chain.account(server.submissions[0].sender).nonce, "1");
});

test("activity validates its origin and rounds before making requests", async (t) => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected request"); });
  for (const url of ["https://example.com", "http://127.0.0.1:8080/path", "http://user@localhost:8080", "http://localhost:8080?x=1"]) {
    await assert.rejects(simulateActivity({ url, log() {} }), /loopback HTTP origin/);
  }
  for (const rounds of [0, -1, 101, 1.5, NaN]) {
    await assert.rejects(simulateActivity({ rounds, log() {} }), /whole number/);
  }
});

test("zero subsidy with insufficient miner funds fails before creating wallets", async (t) => {
  const chain = new HybridChain(":memory:", { blockSubsidy: "0" });
  t.after(() => chain.close());
  const server = mockNode(t, chain);
  await assert.rejects(simulateActivity({ log() {} }), /at least 9 units/);
  assert.equal(server.walletCount(), 0);
  assert.equal(server.submissions.length, 0);
});
