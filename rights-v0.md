# Aurea V0 — Hybrid mining rights

The node and simulator use a fixed schedule of seven rights opportunities for
three PoW anchors. Each anchor confirms a batch of two, two, then three signed
rights blocks. Anchor height counts PoW blocks. Rights blocks are indexed by
anchor height and slot.

## Implementation status

| Component | Implemented behavior |
| --- | --- |
| Fixed split | Seven rights opportunities per three PoW anchors |
| Allocation epochs | Six-anchor work windows with a frozen allocation for the following epoch |
| Expiry and renewal | Replace the active allocation at every epoch boundary |
| Producer selection | Deterministic weighted draws over the frozen credits |
| Provisional blocks | Signed proposals remain pending until a PoW anchor includes them |
| PoW confirmation | The proof commits to the ordered rights batch and missed slots |
| Offline operation | PoW continues after the fallback boundary and missed rights earn zero reward |
| Persistence | SQLite stores anchors and replay rebuilds allocations and accounts |
| Peers | Exchange signatures, verify branches, and adopt greater-work histories |
| React | Display epochs, allocation weights, pending signatures, and confirmed batches |

## Run the prototype

```sh
node src/simulate-rights-v0.js
node src/simulate-rights-v0.js --offline
npm test
./start_frontend.sh
```

The simulation runs four epochs with two miners, takes the second miner offline
for the third epoch, and brings it back for the fourth. It checks frozen
allocations, expiry, renewal, and replay. The `--offline` variant skips all
rights signatures while PoW continues.

The running node uses the same consensus rules with SQLite storage, peer
synchronization, account balances, and the React dashboard. Background mining
advances epochs even when there are no transfers. Run `./start.sh` for two local
peers. The Overview tab shows allocation weights, pending signatures, confirmed
rights blocks, and missed slots. Expand a PoW anchor in Blocks to inspect its
confirmed batch.

For miner payouts and user activity visible in React, start the node and run
`./simulate.sh` in another terminal. It funds three new users with mining rewards
and runs transfers between them. See [installation and usage](install.md#simulate-miner-payouts-and-user-activity)
for options and expected balances.

## Earn and renew rights

An epoch lasts six PoW anchors. Each valid anchor earns its miner one credit
for the following epoch. All anchors have the same two-leading-zero-hex-digit
difficulty, so every credit represents the same work.

The initial epoch collects work with an empty active allocation. At the boundary,
miners who earned at least two of its six credits enter the frozen allocation
for the next epoch with their full credit weight. If nobody qualifies, all
rights slots are unallocated and PoW can continue immediately. Credits expire
at that epoch's end and are replaced by credits earned during it. Current-epoch
work cannot change the current allocation.

| PoW anchor heights | Active epoch | Allocation used | Work being collected |
| --- | --- | --- | --- |
| 1–6 | 0 | Empty bootstrap allocation | Credits for epoch 1 |
| 7–12 | 1 | Credits from anchors 1–6 | Credits for epoch 2 |
| 13–18 | 2 | Credits from anchors 7–12 | Credits for epoch 3 |
| 19–24 | 3 | Credits from anchors 13–18 | Credits for epoch 4 |

For each slot, nodes draw from the frozen credits using SHA-256 of the epoch
seed, next anchor height, and slot index. The seed is the final anchor hash of
the preceding epoch. More credits give a miner more entries in the draw.

## Produce and confirm rights blocks

A selected miner signs a proposal containing the next anchor height, parent
anchor hash, epoch, slot index, and its public key. These initial rights blocks
carry an empty transaction payload and earn the configured subsidy when confirmed.
Transfers are carried by PoW anchors.

Peers exchange pending signatures through `/api/peer/tip`. Proposals are
provisional and affect neither balances nor chainwork. The next PoW anchor
commits to the ordered batch, including signatures and explicit `null` entries
for missed slots. Nodes verify each proposal's signer, hash, parent, epoch, and
slot before accepting the anchor.

An unallocated slot can be skipped immediately. If an allocated slot is missing,
the anchor timestamp must be at least 1,000 ticks after the parent timestamp.
The server uses milliseconds, and the simulator advances an integer clock.
A missed slot earns zero subsidy. Bootstrap and offline periods therefore change
the realized issuance split from the scheduled 70/30 ratio.

## Persist and synchronize

Every PoW anchor adds 256 units of work. Rights signatures add zero work. Nodes
keep their current chain on a tie and adopt a valid branch with more PoW work.
Since every stored height is one fixed-difficulty anchor, height comparisons
also compare work.

Branch replay reconstructs epoch allocations, balances, and rewards. SQLite
replaces a losing suffix atomically after validation. Invalid branches and stale
mining results cannot change the active ledger. Pending signatures are discarded
when the tip changes. Restart replays confirmed anchors and recreates any local
pending signatures.

The default database is `data/aurea-hybrid-v2.sqlite3`. The peer launch scripts use
`data/aurea-hybrid-v2-a.sqlite3` and `data/aurea-hybrid-v2-b.sqlite3`. The new genesis
and peer rule `aurea-hybrid-70-30-v2` start a separate chain from previous ledgers. The default launch paths preserve
existing miner keys.

## Verification and code locations

The automated tests cover the fixed ratio, epoch freezing and replacement,
proposal validation, fallback timing, PoW batch commitments, account rewards,
SQLite restart, peer signature exchange, reorganization, and concurrent mining.
Activity tests also verify miner-funded users, circular payments, exact balances
and nonces, replay, busy retries, and stopping after a lost response. The existing
ordinary-PoW tests also pass.

A live HTTP check with two temporary node processes verified a transfer through
the dashboard's API, progress across allocation epochs, confirmed rights blocks,
continued mining during a peer outage, and synchronization after that peer
restarted with its saved database and key. The React production build succeeds.

| File | Responsibility |
| --- | --- |
| [src/rights-v0.js](src/rights-v0.js) | Epochs, frozen credits, draws, signatures, and anchor validation |
| [src/hybrid-chain.js](src/hybrid-chain.js) | SQLite, accounts, pending signatures, mining, and branch adoption |
| [src/peers.js](src/peers.js) | Peer polling, signature exchange, and branch download |
| [src/server.js](src/server.js) | HTTP API, assets, and background mining |
| [src/simulate-rights-v0.js](src/simulate-rights-v0.js) | Four-epoch simulation with miner outage and recovery |
| [src/simulate-activity.js](src/simulate-activity.js) | Live miner payouts and circular user transfers through the HTTP API |
| [dashboard/app.jsx](dashboard/app.jsx) | React overview and confirmed batch inspection |
| [test/rights-v0.test.js](test/rights-v0.test.js) | Core epoch and confirmation tests |
| [test/hybrid-chain.test.js](test/hybrid-chain.test.js) | Persistence, accounting, and peer integration tests |
| [test/activity.test.js](test/activity.test.js) | Funding, user activity, balances, retries, and response-loss checks |

## Prototype limits

The epoch lengths and difficulty are small so behavior is visible locally.
The longer allocation windows and separate PoW tickets in [the protocol](protocol.md)
remain design targets. This version uses ordinary PoW anchors as allocation work.

Timestamps are miner-controlled. The running node checks a two-minute future
bound, which still permits a miner to advance time and skip signatures. The
previous epoch's final anchor can also bias the lottery seed. Consensus timing,
seed manipulation, and censorship need further analysis before public deployment.
