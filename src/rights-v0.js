import { proofHash, sha256 } from "./consensus.js";
import { isPublicKey, isSignature, signBlockHash, verifyBlockSigner } from "./keys.js";

export const config = Object.freeze({
  powSlots: 3,
  rightsSlots: 7,
  epochLength: 6,
  minCredits: 2,
  fallbackDelay: 1000,
  difficulty: 2,
});
export const workPerPoW = 16n ** BigInt(config.difficulty);
export const genesis = Object.freeze({
  height: 0,
  timestamp: 0,
  hash: sha256(JSON.stringify(["aurea-hybrid-v1-genesis", config])),
});
const meetsTarget = (hash) => typeof hash === "string" && hash.startsWith("0".repeat(config.difficulty));
const epochAt = (height) => Math.floor((height - 1) / config.epochLength);

// Each PoW block closes two, two, then three rights opportunities.
export function rightsSlotCount(height) {
  const position = (height - 1) % config.powSlots;
  return Math.floor((position + 1) * config.rightsSlots / config.powSlots) -
    Math.floor(position * config.rightsSlots / config.powSlots);
}

export function rightsHeader(block) {
  return JSON.stringify(["aurea-rights-v1", block.height, block.parent, block.epoch,
    block.slot, block.minerPublicKey]);
}

export function powHeader(block) {
  return JSON.stringify(["aurea-hybrid-v1", block.height, block.parent, block.timestamp,
    block.epoch, block.minerPublicKey, block.transfer,
    block.rightsBlocks.map((proposal) => proposal === null ? null :
      [proposal.height, proposal.parent, proposal.epoch, proposal.slot,
        proposal.minerPublicKey, proposal.hash, proposal.minerSignature])]);
}

export class RightsChain {
  #blocks = [genesis];
  #credits = new Map();
  #seeds = new Map([[0, genesis.hash]]);

  get tip() { return this.#blocks.at(-1); }
  get blocks() { return [...this.#blocks]; }
  get chainWork() { return BigInt(this.tip.height) * workPerPoW; }
  get epoch() { return epochAt(this.tip.height + 1); }

  fork() {
    const copy = new RightsChain();
    copy.#blocks = [...this.#blocks];
    copy.#credits = new Map(this.#credits);
    copy.#seeds = new Map(this.#seeds);
    return copy;
  }

  activeRights() {
    const credits = this.#credits.get(this.epoch - 1) ?? [];
    const weights = new Map();
    for (const { owner } of credits) weights.set(owner, (weights.get(owner) ?? 0) + 1);
    return credits.filter(({ owner }) => weights.get(owner) >= config.minCredits)
      .map((right) => ({ ...right }));
  }

  selectedMiner(slot = 0) {
    if (!Number.isInteger(slot) || slot < 0 || slot >= rightsSlotCount(this.tip.height + 1)) {
      throw new Error("Invalid rights slot.");
    }
    const rights = this.activeRights().sort((a, b) => a.id < b.id ? -1 : 1);
    if (!rights.length) return null;
    const draw = BigInt("0x" + sha256(JSON.stringify([
      "aurea-epoch-draw-v1", this.#seeds.get(this.epoch), this.tip.height + 1, slot,
    ])));
    return rights[Number(draw % BigInt(rights.length))].owner;
  }

  propose({ publicKey, privateKey }, slot = 0) {
    const proposal = { height: this.tip.height + 1, parent: this.tip.hash,
      epoch: this.epoch, slot, minerPublicKey: publicKey };
    proposal.hash = sha256(rightsHeader(proposal));
    proposal.minerSignature = signBlockHash(proposal.hash, privateKey);
    this.validateProposal(proposal, slot);
    return proposal;
  }

  validateProposal(proposal, slot) {
    if (!proposal || Object.keys(proposal).length !== 7 ||
        proposal.height !== this.tip.height + 1 || proposal.parent !== this.tip.hash ||
        proposal.epoch !== this.epoch || proposal.slot !== slot ||
        !isPublicKey(proposal.minerPublicKey) || !isSignature(proposal.minerSignature) ||
        this.selectedMiner(slot) !== proposal.minerPublicKey ||
        proposal.hash !== sha256(rightsHeader(proposal)) ||
        !verifyBlockSigner(proposal.hash, proposal.minerPublicKey, proposal.minerSignature)) {
      throw new Error("Invalid rights proposal or selected signer.");
    }
  }

  candidate(publicKey, { rightsBlocks, transfer = null, timestamp = this.tip.timestamp + 1 } = {}) {
    return { height: this.tip.height + 1, parent: this.tip.hash, timestamp,
      epoch: this.epoch, minerPublicKey: publicKey, transfer,
      rightsBlocks: rightsBlocks ?? Array(rightsSlotCount(this.tip.height + 1)).fill(null) };
  }

  produce(identity, options = {}) {
    const block = this.candidate(identity.publicKey, options);
    const encoded = powHeader(block);
    let proofNonce = 0;
    let hash = proofHash(encoded, proofNonce);
    while (!meetsTarget(hash)) hash = proofHash(encoded, ++proofNonce);
    Object.assign(block, { proofNonce, hash, minerSignature: signBlockHash(hash, identity.privateKey) });
    return this.append(block);
  }

  append(input, maxTimestamp = Number.MAX_SAFE_INTEGER) {
    // Own the data so callers cannot change a validated batch after acceptance.
    const block = structuredClone(input);
    if (!block || Object.keys(block).length !== 10 ||
        !Number.isSafeInteger(block.height) || block.height !== this.tip.height + 1 ||
        block.parent !== this.tip.hash || block.epoch !== this.epoch ||
        !Number.isSafeInteger(block.timestamp) || block.timestamp <= this.tip.timestamp ||
        block.timestamp > maxTimestamp || !isPublicKey(block.minerPublicKey) ||
        !isSignature(block.minerSignature) || !Number.isSafeInteger(block.proofNonce) || block.proofNonce < 0 ||
        !Array.isArray(block.rightsBlocks) || block.rightsBlocks.length !== rightsSlotCount(block.height)) {
      throw new Error("Invalid PoW anchor header.");
    }
    for (const [slot, proposal] of block.rightsBlocks.entries()) {
      if (proposal === null) {
        if (this.selectedMiner(slot) !== null && block.timestamp < this.tip.timestamp + config.fallbackDelay) {
          throw new Error("Rights fallback is too early.");
        }
      } else {
        this.validateProposal(proposal, slot);
      }
    }
    if (block.hash !== proofHash(powHeader(block), block.proofNonce) || !meetsTarget(block.hash) ||
        !verifyBlockSigner(block.hash, block.minerPublicKey, block.minerSignature)) {
      throw new Error("Invalid anchor proof or signature.");
    }
    // Fixed-difficulty work in epoch E buys rights only in epoch E + 1.
    const credits = [...(this.#credits.get(block.epoch) ?? []),
      { id: block.hash, owner: block.minerPublicKey }];
    this.#credits.set(block.epoch, credits);
    if (block.height % config.epochLength === 0) this.#seeds.set(block.epoch + 1, block.hash);
    for (const proposal of block.rightsBlocks) if (proposal) Object.freeze(proposal);
    if (block.transfer) Object.freeze(block.transfer);
    Object.freeze(block.rightsBlocks);
    this.#blocks.push(Object.freeze(block));
    return this.tip;
  }

  adoptBranch(blocks) {
    const candidate = new RightsChain();
    if (blocks[0]?.height !== 0 || blocks[0]?.hash !== genesis.hash) throw new Error("Wrong genesis.");
    for (const block of blocks.slice(1)) candidate.append(block);
    if (candidate.chainWork <= this.chainWork) return false;
    this.#blocks = candidate.#blocks;
    this.#credits = candidate.#credits;
    this.#seeds = candidate.#seeds;
    return true;
  }
}
