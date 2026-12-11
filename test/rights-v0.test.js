import assert from "node:assert/strict";
import { test } from "node:test";
import { loadNodeIdentity, signBlockHash } from "../src/keys.js";
import { proofHash } from "../src/consensus.js";
import { config, powHeader, RightsChain, rightsSlotCount, workPerPoW } from "../src/rights-v0.js";

const miner = () => loadNodeIdentity(":memory:");
function advance(chain, count, identity) {
  for (let index = 0; index < count; index++) {
    const rightsBlocks = Array.from({ length: rightsSlotCount(chain.tip.height + 1) }, (_, slot) =>
      chain.selectedMiner(slot) === identity.publicKey ? chain.propose(identity, slot) : null);
    chain.produce(identity, { rightsBlocks, timestamp: chain.tip.timestamp + config.fallbackDelay });
  }
}
function resign(block, identity) {
  let proofNonce = 0;
  let hash = proofHash(powHeader(block), proofNonce);
  while (!hash.startsWith("0".repeat(config.difficulty))) hash = proofHash(powHeader(block), ++proofNonce);
  return { ...block, proofNonce, hash, minerSignature: signBlockHash(hash, identity.privateKey) };
}

test("the fixed schedule has seven rights slots per three PoW anchors", () => {
  for (const start of [1, 4, 100]) {
    assert.deepEqual([0, 1, 2].map((offset) => rightsSlotCount(start + offset)), [2, 2, 3]);
  }
});

test("allocation is frozen for an epoch and expires at the following boundary", () => {
  const chain = new RightsChain();
  const first = miner();
  const second = miner();
  advance(chain, config.epochLength, first);
  assert.equal(chain.epoch, 1);
  const snapshot = chain.activeRights();
  assert.equal(snapshot.length, config.epochLength);
  assert.ok(snapshot.every((right) => right.owner === first.publicKey));
  advance(chain, config.epochLength - 1, second);
  assert.deepEqual(chain.activeRights(), snapshot);
  advance(chain, 1, second);
  assert.equal(chain.epoch, 2);
  assert.ok(chain.activeRights().every((right) => right.owner === second.publicKey));
  assert.ok(chain.activeRights().every((right) => !snapshot.some((old) => old.id === right.id)));
});

test("the lottery requires two credits and preserves an eligible miner's full weight", () => {
  const chain = new RightsChain();
  const eligible = miner();
  const others = Array.from({ length: 4 }, miner);
  advance(chain, 2, eligible);
  for (const other of others) advance(chain, 1, other);

  assert.deepEqual(chain.activeRights().map(({ owner }) => owner),
    [eligible.publicKey, eligible.publicKey]);
  assert.equal(chain.selectedMiner(), eligible.publicKey);
});

test("PoW continues immediately when each miner earns only one credit", () => {
  const chain = new RightsChain();
  const miners = Array.from({ length: config.epochLength }, miner);
  for (const identity of miners) advance(chain, 1, identity);

  assert.deepEqual(chain.activeRights(), []);
  assert.equal(chain.selectedMiner(), null);
  const timestamp = chain.tip.timestamp + 1;
  assert.equal(chain.produce(miners[0], { timestamp }).timestamp, timestamp);
});

test("rights remain provisional until a PoW anchor confirms its complete batch", () => {
  const chain = new RightsChain();
  const owner = miner();
  const outsider = miner();
  advance(chain, config.epochLength, owner);
  const tip = chain.tip;
  const work = chain.chainWork;
  const rights = chain.activeRights();
  const proposals = [chain.propose(owner, 0), chain.propose(owner, 1)];
  assert.equal(chain.tip, tip);
  assert.equal(chain.chainWork, work);
  assert.throws(() => chain.propose(outsider, 0), /selected signer/);
  const bad = structuredClone(proposals);
  bad[1].minerSignature = "0".repeat(128);
  assert.throws(() => chain.produce(owner, { rightsBlocks: bad }), /selected signer/);
  assert.equal(chain.tip, tip);
  assert.deepEqual(chain.activeRights(), rights);
  const block = chain.produce(outsider, { rightsBlocks: proposals });
  assert.deepEqual(block.rightsBlocks, proposals);
  assert.equal(chain.chainWork, work + workPerPoW);
  assert.deepEqual(chain.activeRights(), rights);
  assert.throws(() => chain.validateProposal(proposals[0], 0), /selected signer/);
});

test("fallback waits for the boundary and a PoW proof commits to every slot", () => {
  const chain = new RightsChain();
  const owner = miner();
  advance(chain, config.epochLength, owner);
  assert.throws(() => chain.produce(owner), /too early/);
  const replay = chain.fork();
  const block = chain.produce(owner, { timestamp: chain.tip.timestamp + config.fallbackDelay });
  const tampered = structuredClone(block);
  tampered.rightsBlocks[0] = replay.propose(owner, 0);
  assert.throws(() => replay.append(tampered), /proof or signature/);
  const duplicate = structuredClone(tampered);
  duplicate.rightsBlocks[1] = duplicate.rightsBlocks[0];
  assert.throws(() => replay.append(resign(duplicate, owner)), /selected signer/);
  replay.append(block);
  assert.deepEqual(replay.tip, block);
});

test("fork choice uses PoW work and replay reconstructs allocations", () => {
  const chain = new RightsChain();
  const fork = new RightsChain();
  const first = miner();
  const second = miner();
  advance(chain, 12, first);
  advance(fork, 12, second);
  assert.equal(chain.adoptBranch(fork.blocks), false);
  advance(fork, 1, second);
  assert.equal(chain.adoptBranch(fork.blocks), true);
  assert.deepEqual(chain.activeRights(), fork.activeRights());
  assert.equal(chain.tip.hash, fork.tip.hash);
});
