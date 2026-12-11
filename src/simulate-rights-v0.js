import assert from "node:assert/strict";
import { loadNodeIdentity } from "./keys.js";
import { config, RightsChain, rightsSlotCount } from "./rights-v0.js";

const miners = [loadNodeIdentity(":memory:"), loadNodeIdentity(":memory:")];
const chain = new RightsChain();
const allOffline = process.argv.includes("--offline");
const counts = { POW: 0, RIGHTS: 0, missed: 0 };
const snapshots = [];

// Four short epochs cover bootstrap, frozen allocation, expiry, and renewal.
for (let height = 1; height <= config.epochLength * 4; height++) {
  const epoch = chain.epoch;
  // The second miner leaves after earning rights, then returns next epoch.
  const secondOffline = epoch === 2;
  const online = miners.filter((_, index) => !secondOffline || index === 0);
  const rightsBlocks = Array.from({ length: rightsSlotCount(height) }, (_, slot) => {
    const winner = chain.selectedMiner(slot);
    const identity = online.find((miner) => miner.publicKey === winner);
    return identity && !allOffline ? chain.propose(identity, slot) : null;
  });
  const active = chain.activeRights();
  if ((height - 1) % config.epochLength === 0) {
    snapshots.push(active.map((right) => right.id));
  } else {
    assert.deepEqual(active.map((right) => right.id), snapshots.at(-1));
  }
  const block = chain.produce(online[(height - 1) % online.length], {
    rightsBlocks, timestamp: chain.tip.timestamp + config.fallbackDelay,
  });
  counts.POW++;
  counts.RIGHTS += block.rightsBlocks.filter(Boolean).length;
  counts.missed += block.rightsBlocks.filter((proposal) => proposal === null).length;
}
assert.equal(snapshots[0].length, 0);
for (let epoch = 1; epoch < snapshots.length; epoch++) {
  assert.equal(snapshots[epoch].length, config.epochLength);
  assert.ok(snapshots[epoch].every((id) => !snapshots[epoch - 1].includes(id)));
}
const replay = new RightsChain();
assert.equal(replay.adoptBranch(chain.blocks), true);
assert.deepEqual(replay.activeRights(), chain.activeRights());
console.log({ ...counts, epochs: 4, powHeight: chain.tip.height,
  chainWork: chain.chainWork.toString(), renewalVerified: true, singleMinerOutageVerified: true });
