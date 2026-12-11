import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Chain } from "../src/chain.js";
import { HybridChain, hybridRules } from "../src/hybrid-chain.js";
import { addressFromPublicKey } from "../src/keys.js";
import { config, workPerPoW } from "../src/rights-v0.js";
import { PeerSync } from "../src/peers.js";
import { setTimeout as delay } from "node:timers/promises";

const alice = "01".repeat(20);
const bob = "02".repeat(20);
const transfer = (amount = "1", nonce = "0") => ({ sender: alice, recipient: bob, amount, nonce });
async function* batches(blocks) { yield blocks; }
async function advance(chain, count) {
  for (let index = 0; index < count; index++) {
    const previous = chain.blocks(chain.tip.height, chain.tip.height, 1)[0];
    await chain.mineBlock(null, { timestamp: previous.timestamp + config.fallbackDelay });
  }
}
async function copy(source, target) {
  const ancestor = { height: 0, hash: target.genesisHash };
  return target.adoptBranch(ancestor, source.tip, batches(source.blocks(1, source.tip.height, -1)));
}

test("hybrid restart preserves epoch allocation, confirmed rights, accounts, and miner identity", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "aurea-hybrid-"));
  const path = join(directory, "chain.sqlite3");
  let chain = new HybridChain(path, { blockSubsidy: "3" });
  t.after(async () => { await chain.close(); await rm(directory, { recursive: true, force: true }); });
  await advance(chain, 12);
  const snapshot = chain.status();
  assert.equal(snapshot.hybrid.epoch, 2);
  assert.equal(snapshot.hybrid.confirmed_rights, 14);
  assert.equal(snapshot.hybrid.missed_slots, 14);
  assert.equal(chain.account(addressFromPublicKey(chain.publicKey)).balance, String((12 + 14) * 3));
  const publicKey = chain.publicKey;
  await chain.close();
  chain = new HybridChain(path);
  assert.equal(chain.publicKey, publicKey);
  assert.equal(chain.blockSubsidy, "3");
  assert.deepEqual(chain.status(), snapshot);
  await assert.rejects(chain.submit({ ...transfer("100"), fee: "1" }), /insufficient balance/);
  const minerBalance = BigInt(chain.account(addressFromPublicKey(publicKey)).balance);
  const result = await chain.submit({ ...transfer("10"), fee: "9" });
  assert.equal(result.account.balance, "81");
  assert.deepEqual(chain.status().treasury, { balance: "2", fee_percent: 25 });
  const [anchor] = chain.blocks(result.height, result.height, 1);
  const subsidies = 3n * BigInt(1 + anchor.rightsBlocks.filter(Boolean).length);
  assert.equal(chain.account(addressFromPublicKey(publicKey)).balance, String(minerBalance + subsidies + 7n));
  assert.equal(chain.account(bob).balance, "110");
  await chain.close();
  chain = new HybridChain(path);
  assert.equal(chain.status().treasury.balance, "2");
  assert.equal(chain.account(alice).nonce, "1");
  assert.equal(chain.account(bob).balance, "110");
});

test("proposals are provisional, peer-confirmed, and fall back when their owner goes offline", async (t) => {
  const owner = new HybridChain(":memory:");
  const other = new HybridChain(":memory:");
  t.after(() => Promise.all([owner.close(), other.close()]));
  await advance(owner, 6);
  await copy(owner, other);
  const minerAddress = addressFromPublicKey(owner.publicKey);
  const before = other.account(minerAddress);
  other.receiveProposals(owner.proposals());
  assert.deepEqual(other.account(minerAddress), before);
  await advance(other, 1);
  assert.equal(other.status().hybrid.confirmed_rights, 2);
  assert.equal(other.account(minerAddress).balance, "8");
  await advance(other, 1);
  assert.equal(other.status().hybrid.confirmed_rights, 2);
  assert.equal(other.status().hybrid.missed_slots, 16);
  await copy(other, owner);
  assert.deepEqual(owner.account(minerAddress), other.account(minerAddress));
  assert.deepEqual(owner.status().hybrid.active_rights, other.status().hybrid.active_rights);
});

test("a rejected hybrid branch leaves SQLite, accounts, and allocation unchanged", async (t) => {
  const source = new HybridChain(":memory:");
  const target = new HybridChain(":memory:");
  t.after(() => Promise.all([source.close(), target.close()]));
  await advance(source, 7);
  const original = target.status();
  const blocks = source.blocks(1, 7, -1);
  blocks[6].rightsBlocks[0].minerSignature = "0".repeat(128);
  await assert.rejects(target.adoptBranch(target.tip, source.tip, batches(blocks)), /selected signer/);
  assert.deepEqual(target.status(), original);
  assert.deepEqual(target.blocks(1, 7, -1), []);
  assert.equal(target.account(addressFromPublicKey(source.publicKey)).balance, "0");
});

test("more PoW replaces hybrid balances and rights and tie work keeps the current chain", async (t) => {
  const local = new HybridChain(":memory:");
  const peer = new HybridChain(":memory:");
  t.after(() => Promise.all([local.close(), peer.close()]));
  await local.submit({ ...transfer("5"), fee: "12" });
  await advance(local, 11);
  await advance(peer, 12);
  assert.equal(await copy(peer, local), false);
  assert.equal(local.status().treasury.balance, "3");
  await peer.submit({ ...transfer("5"), fee: "4" });
  assert.equal(await copy(peer, local), true);
  assert.equal(local.status().treasury.balance, "1");
  assert.deepEqual(local.status().hybrid.active_rights, peer.status().hybrid.active_rights);
  assert.equal(local.account(addressFromPublicKey(local.publicKey)).balance, "0");
  assert.equal(local.account(alice).balance, "91");
  assert.equal(local.status().chain_work, (13n * workPerPoW).toString());
});

test("a hybrid branch is rechecked after concurrent local mining", async (t) => {
  const local = new HybridChain(":memory:");
  const peer = new HybridChain(":memory:");
  t.after(() => Promise.all([local.close(), peer.close()]));
  await advance(peer, 1);
  const genesis = local.tip;
  async function* delayed() {
    yield peer.blocks(1, 1, 1);
    await local.submit(transfer());
  }
  assert.equal(await local.adoptBranch(genesis, peer.tip, delayed()), false);
  assert.equal(local.account(alice).nonce, "1");
});

test("hybrid peer sync exchanges signed proposals using its own rules", async (t) => {
  const local = new HybridChain(":memory:");
  const peer = new HybridChain(":memory:");
  const sync = new PeerSync(local, ["http://127.0.0.1:8081"]);
  t.after(async () => { await sync.stop(); await local.close(); await peer.close(); });
  await advance(peer, 6);
  t.mock.method(globalThis, "fetch", async (input, options) => {
    assert.equal(options.headers["X-Aurea-Peer-Rules"], hybridRules);
    const url = new URL(input);
    if (url.pathname === "/api/peer/tip") return Response.json({
      genesis: peer.genesisHash, tip: peer.tip, rules: hybridRules,
      block_subsidy: peer.blockSubsidy, proposals: peer.proposals(),
    });
    return Response.json(peer.blocks(Number(url.searchParams.get("from")),
      Number(url.searchParams.get("through")), Number(url.searchParams.get("limit"))));
  });
  sync.start("http://127.0.0.1:8082");
  for (let attempt = 0; attempt < 100 && sync.status()[0].status !== "Synced"; attempt++) await delay(20);
  assert.equal(sync.status()[0].status, "Synced");
  assert.equal(local.status().hybrid.pending_slots.filter((slot) => slot.signed).length, 2);
  await advance(local, 1);
  assert.equal(local.status().hybrid.confirmed_rights, 2);
});

test("opening an existing PoW ledger as hybrid reports the format mismatch", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "aurea-format-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "legacy.sqlite3");
  const legacy = new Chain(path);
  await legacy.submit(transfer());
  const tip = legacy.tip;
  await legacy.close();
  assert.throws(() => new HybridChain(path), /separate database/);
  const restored = new Chain(path);
  assert.deepEqual(restored.tip, tip);
  await restored.close();
});

test("invalid user transfers leave hybrid balances, nonces, and work unchanged", async (t) => {
  const chain = new HybridChain(":memory:");
  t.after(() => chain.close());
  const original = chain.status();
  for (const input of [transfer("101"), transfer("1", "1"), transfer("0"),
    { ...transfer(), recipient: alice }, { ...transfer(), amount: "-1" },
    { ...transfer(), sender: addressFromPublicKey(chain.publicKey) }]) {
    await assert.rejects(chain.submit(input));
    assert.deepEqual(chain.status(), original);
    assert.deepEqual(chain.account(alice), { address: alice, balance: "100", nonce: "0" });
    assert.equal(chain.account(bob).balance, "100");
  }
});

test("concurrent submissions with the same nonce commit exactly once", async (t) => {
  const chain = new HybridChain(":memory:");
  t.after(() => chain.close());
  const results = await Promise.allSettled([chain.submit(transfer("5")), chain.submit(transfer("5"))]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.equal(rejected.reason.status, 409);
  assert.equal(chain.tip.height, 1);
  assert.deepEqual(chain.account(alice), { address: alice, balance: "95", nonce: "1" });
  assert.equal(chain.account(bob).balance, "105");
});

test("a miner spends only confirmed rewards and receives the current anchor subsidy once", async (t) => {
  const chain = new HybridChain(":memory:");
  t.after(() => chain.close());
  const address = addressFromPublicKey(chain.publicKey);
  const payout = { sender: address, recipient: bob, amount: "1", nonce: "0" };
  await assert.rejects(chain.submit(payout), /insufficient balance/);
  await advance(chain, 12);
  assert.equal(chain.account(address).balance, "26");
  await chain.submit({ ...payout, amount: "26" });
  assert.equal(chain.account(bob).balance, "126");
  // This anchor includes two rights rewards and one ordinary PoW reward.
  assert.deepEqual(chain.account(address), { address, balance: "3", nonce: "1" });
});
