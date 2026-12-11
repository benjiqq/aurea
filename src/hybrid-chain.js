import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { Ledger, readBlockTransfer, readTransfer, TransferError } from "./chain.js";
import { loadNodeIdentity, signBlockHash } from "./keys.js";
import { config, genesis, powHeader, RightsChain, rightsSlotCount } from "./rights-v0.js";

export const hybridRules = "aurea-hybrid-70-30-v2";
const maxClockSkew = 120_000;

function mine(header) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./miner.js", import.meta.url), {
      workerData: { header, difficulty: config.difficulty },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("Miner exited before returning proof of work.")));
  });
}

export class HybridChain {
  #db;
  #identity;
  #state;
  #subsidy;
  #mining;
  #pending = new Map();

  constructor(path, { keyPath, blockSubsidy } = {}) {
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`
        PRAGMA locking_mode = EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS blocks (height INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `);
      const saved = this.#db.prepare("SELECT value FROM settings WHERE name = 'block_subsidy'").get();
      const subsidy = blockSubsidy ?? saved?.value ?? "1";
      if (typeof subsidy !== "string" || !/^[0-9]{1,78}$/.test(subsidy)) {
        throw new Error("AUREA_BLOCK_SUBSIDY must be a nonnegative decimal integer.");
      }
      this.#subsidy = BigInt(subsidy);
      if (saved && saved.value !== this.blockSubsidy) {
        throw new Error("AUREA_BLOCK_SUBSIDY differs from the saved ledger setting. Reset the ledger to change it.");
      }
      this.#db.prepare("INSERT OR IGNORE INTO blocks VALUES (0, ?)").run(JSON.stringify(genesis));
      if (this.#db.prepare("SELECT body FROM blocks WHERE height = 0").get().body !== JSON.stringify(genesis)) {
        throw new Error("Database genesis does not match Aurea hybrid v1. Use a separate database for the hybrid chain.");
      }
      const highest = this.#db.prepare("SELECT MAX(height) AS height FROM blocks").get().height;
      this.#state = this.#replay(highest);
      this.#identity = loadNodeIdentity(path, keyPath);
      this.#db.prepare("INSERT OR IGNORE INTO settings VALUES ('block_subsidy', ?)").run(this.blockSubsidy);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #emptyState() {
    return { consensus: new RightsChain(), ledger: new Ledger(this.#subsidy) };
  }

  #copyState() {
    return { consensus: this.#state.consensus.fork(),
      ledger: new Ledger(this.#subsidy, this.#state.ledger.tip, new Map(this.#state.ledger.accounts)) };
  }

  #apply(state, input, maxTimestamp = Number.MAX_SAFE_INTEGER) {
    const transfer = input.transfer === null ? null : readBlockTransfer(input.transfer);
    const block = state.consensus.append(input, maxTimestamp);
    // Proposals have no account effects until the enclosing PoW is validated.
    for (const proposal of block.rightsBlocks) {
      if (proposal) state.ledger.apply(proposal, state.ledger.changesFor(null, proposal.minerPublicKey));
    }
    state.ledger.apply(block, state.ledger.changesFor(transfer, block.minerPublicKey));
  }

  #replay(through) {
    const state = this.#emptyState();
    for (const block of this.blocks(1, through, -1)) this.#apply(state, block);
    if (state.consensus.tip.height !== through) throw new Error("Stored chain has a missing block.");
    return state;
  }

  get tip() {
    const { height, hash } = this.#state.consensus.tip;
    return { height, hash };
  }
  get genesisHash() { return genesis.hash; }
  get publicKey() { return this.#identity.publicKey; }
  get blockSubsidy() { return this.#subsidy.toString(); }
  get consensusRules() { return hybridRules; }
  account(address) { return this.#state.ledger.account(address); }
  hashAt(height) {
    const row = this.#db.prepare("SELECT body FROM blocks WHERE height = ?").get(height);
    return row && JSON.parse(row.body).hash;
  }
  blocks(from, through, limit) {
    return this.#db.prepare("SELECT body FROM blocks WHERE height BETWEEN ? AND ? ORDER BY height LIMIT ?")
      .all(from, through, limit).map(({ body }) => JSON.parse(body));
  }

  proposals() {
    const consensus = this.#state.consensus;
    for (let slot = 0; slot < rightsSlotCount(this.tip.height + 1); slot++) {
      if (!this.#pending.has(slot) && consensus.selectedMiner(slot) === this.publicKey) {
        this.#pending.set(slot, consensus.propose(this.#identity, slot));
      }
    }
    return [...this.#pending.values()].map((proposal) => ({ ...proposal }));
  }

  receiveProposals(proposals) {
    if (!Array.isArray(proposals) || proposals.length > 3) throw new Error("Invalid proposal batch.");
    for (const proposal of proposals) this.#state.consensus.validateProposal(proposal, proposal?.slot);
    for (const proposal of proposals) this.#pending.set(proposal.slot, Object.freeze({ ...proposal }));
  }

  status() {
    const consensus = this.#state.consensus;
    this.proposals();
    const confirmed = consensus.blocks.slice(1);
    const rights = confirmed.flatMap((block) => block.rightsBlocks).filter(Boolean).length;
    return {
      tip: this.tip, chain_work: consensus.chainWork.toString(), mining: Boolean(this.#mining),
      difficulty: config.difficulty, block_subsidy: this.blockSubsidy,
      treasury: this.#state.ledger.treasuryStatus(),
      recent_blocks: this.blocks(Math.max(1, this.tip.height - 19), this.tip.height, 20).reverse(),
      hybrid: { rules: hybridRules, rights_percent: 70, pow_percent: 30,
        epoch: consensus.epoch, epoch_length: config.epochLength,
        epoch_progress: this.tip.height % config.epochLength,
        active_rights: consensus.activeRights(), confirmed_rights: rights,
        missed_slots: confirmed.reduce((sum, block) => sum + block.rightsBlocks.filter((item) => item === null).length, 0),
        pending_slots: Array.from({ length: rightsSlotCount(this.tip.height + 1) }, (_, slot) => ({
          slot, owner: consensus.selectedMiner(slot), signed: this.#pending.has(slot),
        })),
      },
    };
  }

  async mineBlock(transfer = null, { timestamp } = {}) {
    if (this.#mining) throw new TransferError("The node is mining another block. Try again shortly.", 409);
    this.proposals();
    const parent = this.#state.consensus.tip;
    const rightsBlocks = Array.from({ length: rightsSlotCount(parent.height + 1) }, (_, slot) => this.#pending.get(slot) ?? null);
    const time = timestamp ?? Math.max(Date.now(), parent.timestamp + 1);
    if (time > Date.now() + maxClockSkew) throw new TransferError("The chain tip is ahead of the local clock.", 409);
    if (rightsBlocks.some((proposal, slot) => proposal === null && this.#state.consensus.selectedMiner(slot) !== null) &&
        time < parent.timestamp + config.fallbackDelay) {
      throw new TransferError("Waiting for rights signatures or the fallback deadline.", 409);
    }
    const candidate = this.#state.consensus.candidate(this.publicKey, { rightsBlocks, transfer, timestamp: time });
    this.#mining = mine(powHeader(candidate));
    try {
      const proof = await this.#mining;
      if (parent.hash !== this.tip.hash) throw new TransferError("The chain tip changed while mining. Try again.", 409);
      const block = { ...candidate, ...proof, minerSignature: signBlockHash(proof.hash, this.#identity.privateKey) };
      const state = this.#copyState();
      this.#apply(state, block, Date.now() + maxClockSkew);
      this.#db.prepare("INSERT INTO blocks VALUES (?, ?)").run(block.height, JSON.stringify(block));
      this.#state = state;
      this.#pending.clear();
      return block;
    } finally {
      this.#mining = undefined;
    }
  }

  async submit(input) {
    const transfer = readTransfer(input);
    this.#state.ledger.checkTransfer(transfer);
    const wait = this.#state.consensus.tip.timestamp + config.fallbackDelay - Date.now();
    if (wait > 0) await delay(Math.min(wait, config.fallbackDelay));
    const block = await this.mineBlock(transfer);
    return { height: block.height, hash: block.hash, account: this.account(transfer.sender) };
  }

  async adoptBranch(ancestor, tip, batches) {
    // Heights count PoW anchors, each with the same work, regardless of its batch size.
    if (tip.height <= this.tip.height || this.hashAt(ancestor.height) !== ancestor.hash) return false;
    const state = ancestor.height === this.tip.height ? this.#copyState() : this.#replay(ancestor.height);
    const blocks = [];
    for await (const batch of batches) {
      for (const block of batch) {
        this.#apply(state, block, Date.now() + maxClockSkew);
        blocks.push(state.consensus.tip);
      }
    }
    if (state.consensus.tip.height !== tip.height || state.consensus.tip.hash !== tip.hash) {
      throw new Error("Branch does not reach its advertised tip.");
    }
    if (state.consensus.chainWork <= this.#state.consensus.chainWork || this.hashAt(ancestor.height) !== ancestor.hash) return false;
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("DELETE FROM blocks WHERE height > ?").run(ancestor.height);
      const insert = this.#db.prepare("INSERT INTO blocks VALUES (?, ?)");
      for (const block of blocks) insert.run(block.height, JSON.stringify(block));
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    this.#state = state;
    this.#pending.clear();
    return true;
  }

  async close() {
    await this.#mining?.catch(() => {});
    this.#db.close();
  }
}
