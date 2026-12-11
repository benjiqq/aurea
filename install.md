# Install and run the Aurea node

A local hybrid chain in Node.js with 70% mining-rights opportunities and 30% PoW anchors.

## Run locally

To build and view the React dashboard, run from this directory.

```sh
./start_frontend.sh
```

The script installs dependencies if needed, builds React, and starts the node
that serves the dashboard and its API at <http://127.0.0.1:8080>. Press Ctrl+C
to stop. Set `PORT` to use another port.

Requires Node.js 22.13 or newer and npm. From this directory:

```sh
npm ci
npm run build
npm start
```

Open [the explorer](http://127.0.0.1:8080). **Overview** shows chain and peer
status. In **Transfers**, select **Use demo accounts** to prepare a transfer.
Each demo account starts with 100 units. In **Blocks**, expand a block to see
its parent, nonces, mining public key, and confirmed rights blocks.
Overview also shows the active epoch, frozen allocation, and pending rights signatures.

The default node and the launch scripts store signing keys under `secrets/` as
`<database filename>.node-key.pem`. Set `AUREA_NODE_KEY` to override the key path.
When you set `AUREA_DB` manually without a key path, the key lives beside that
database.
The proof of work commits to the public key and peers verify the node's
signature over the block hash.

**Wallets** shows the miner account and lets you look up any address. Select
**Generate wallet** to create a random Ed25519 keypair and look up its new
address. Open **Show private key** to save the PEM key. Generated wallets are
returned once and do not receive a starting balance. Transfers on this demo
are unsigned.

The server listens on loopback. Transfers are unsigned, so anyone with local
access to the node can spend from any funded account. Each transfer produces one
PoW anchor. Background mining also produces empty anchors every roughly 1.5–3 seconds
to advance epochs. A worker searches for a nonce that makes the SHA-256 anchor hash
start with two hexadecimal zeros. The node checks the proof, parent, height, amount,
balance, and sender nonce before committing the block.

The chain uses its own genesis and block format. SQLite saves blocks in
`data/aurea-hybrid-v2.sqlite3` by default. The node verifies and replays them at startup. Set `PORT` or `AUREA_DB` to change the HTTP port or
database path. Use a separate database for each process.

The header shows the node's public key. The miner's account address and
balance appear below it. Each PoW anchor and each rights block it confirms credits a subsidy to its
producer. Pending rights signatures have no balance effect. Missed slots earn
zero subsidy. Replay reconstructs the same rewards. Select
**Fund miner** to prepare a transfer from a demo account to the miner. Review
the sender and amount before submitting. To spend that balance, select
**Send from miner**, enter a recipient and amount, and submit the transfer.

## Simulate miner payouts and user activity

Start `./start_frontend.sh` in one terminal, then run the activity simulation in
another terminal from this directory.

```sh
./simulate.sh
```

The script creates three user wallets, waits for the miner to earn enough funds,
and sends 3 units from the miner to each user. It then runs three rounds of
1-unit transfers around the users, producing 12 transfers in total. Each user
finishes with 3 units and a transfer nonce of 3. Wallet addresses, confirmed
anchor heights, and final balances are printed in the terminal. Open the
explorer's Blocks tab to inspect the activity, or look up an address in Wallets.

Each run creates three new users. The simulation uses the running node's ledger
and mining rewards. The demo's transfers are unsigned, so the script needs only
the generated addresses.

```sh
./simulate.sh --url http://127.0.0.1:8081 --rounds 5
./simulate.sh --help
```

The default node address is `http://127.0.0.1:8080`. Only loopback HTTP origins
are accepted. The round count can be 1–100. Each transfer retries a rejected
busy response up to ten times. A request with an uncertain outcome stops the
script so recent blocks can be checked before another run. With a zero block
subsidy, the miner needs at least 9 existing units to fund all three users.

## Run two peers

Run both peers from this directory after installing dependencies:

```sh
./start.sh
```

Open [node A](http://127.0.0.1:8081) and [node B](http://127.0.0.1:8082).
Send a demo transfer on either node and watch the other catch up. The script
builds the explorer and reuses each miner's key file. Use `./stop.sh` from
another terminal to stop both peers. Use `./start.sh --standalone` and
`./stop.sh --standalone` for the node on port 8080. Run `./stop.sh --all` to
stop the peer pair and the standalone node together.

To start over, stop the nodes and run `./reset.sh`. The script uses
`lsof` to check that the databases and ports are free, archives the peer
ledgers under `data/.aurea-reset/`, and restarts from genesis with the same miner
keys. Use `./reset.sh --standalone` for the standalone ledger.
At genesis each demo account has 100 units and miner balances start at 0.

Set `AUREA_BLOCK_SUBSIDY` to a nonnegative whole number of units. The default
is 1. All peers on a network must use the same amount. The database remembers
its subsidy so that restart and replay use the same ledger rules. To change
the amount, set it when resetting the chain.

```sh
AUREA_BLOCK_SUBSIDY=3 ./reset.sh
```

For manual startup, `AUREA_PEERS` accepts comma-separated loopback HTTP origins.
Each node polls its configured peers about once a second.

### Fork choice

Each PoW anchor contributes 256 units of work at the fixed two-zero target.
Rights blocks add zero work. Anchor height counts only PoW blocks. Nodes keep their current tip on a tie. When a peer has more
work, the node finds the last shared block, verifies the peer's branch in
batches, and checks that its work still beats the local chain. Incoming block
timestamps can be up to two minutes ahead of the local clock.

The node replaces the losing suffix in one SQLite transaction and publishes the
winning branch's balances and nonces. A displaced transfer can be submitted
again if it is absent from the winning branch. A miner whose parent changed during
the search discards its result and returns a conflict so the sender can retry.

## HTTP API

- `GET /api/status` returns the tip, cumulative work, difficulty, block subsidy, miner state,
  node public key, miner account, peer status, the 20 latest anchors, and hybrid
  epoch, allocation, pending-signature, and confirmed-rights statistics.
  The `treasury` field reports its balance and fee percentage.
- `POST /api/wallets` generates a random Ed25519 keypair and returns
  `address`, `publicKey` (hex), and `privateKey` (PKCS#8 PEM).
- `GET /api/accounts/<address>` returns a balance and the next transfer nonce.
- `POST /api/transfers` accepts a JSON object with `sender`, `recipient`,
  `amount`, `nonce`, and optional `fee`. Addresses are 40 lowercase hex characters.
  Amount, nonce, and fee are decimal strings. An omitted fee is zero. The sender
  pays the amount plus the fee. The protocol treasury receives 25% of the fee,
  rounded down to whole units, and the anchor miner receives the remainder.
  The treasury has no withdrawal mechanism. A successful response contains the mined
  block's height and hash, along with the updated sender account.
- Peer requests send `X-Aurea-Peer-Rules: aurea-hybrid-70-30-v2`.
- `GET /api/peer/tip` returns the genesis hash, active tip, rules version,
  configured block subsidy, and pending rights signatures for the next anchor.
- `GET /api/peer/blocks?from=1&through=5&anchor=<hash>&limit=32` returns up to 32
  active blocks in ascending order. The anchor is the active block hash at
  `through`. A changed anchor returns HTTP 409.

Run `npm test` for the fork choice, validation, and mining race tests.

See [Mining rights V0](rights-v0.md) for epoch rules, fallback timing, and prototype limits.
