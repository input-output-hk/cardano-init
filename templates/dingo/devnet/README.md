# Devnet — Dingo

[Dingo](https://github.com/blinklabs-io/dingo) runs a private, single-node
Cardano chain with a Blockfrost-compatible API, including the script
evaluation endpoints off-chain builders need. It runs from npm with
`npx @blinklabs/dingo devnet`, so it needs only Node 22 or later.

## Tasks

| Command | Action |
|---|---|
| `just test` | Start a throwaway chain, check its API and faucet, run the off-chain integration tests against it, and tear it down. |
| `just dev` | Start or resume the persistent chain in `.dingo-devnet/` and write its connection details to `../.env`. |
| `just fund ADDRESS [LOVELACE]` | Pay from the faucet; the default is 100 ADA. |
| `just faucet-address` | Print the faucet address. |
| `just clean` | Delete the persistent chain and clear its `.env` values. |

`just dev` writes these keys to `../.env`:

| Key | Value |
|---|---|
| `INDEXER_URL` | `http://127.0.0.1:3000/api/v0/` |
| `INDEXER_PORT` | `3000` |
| `NODE_SOCKET_PATH` | The node's socket, `.dingo-devnet/state/dingo.socket` |
| `DEVNET_FUND_SCRIPT` | `scripts/fund.mjs`, which off-chain tests run as `node <script> <address> <lovelace>` to fund a wallet through the devnet's faucet on `127.0.0.1:3010` |

The chain uses network magic 42, 1-second slots and 600-slot epochs. The
faucet holds 900,000 test ADA at genesis. Its keys are public test fixtures
for this local network only.

If the project's path is too long for a Unix socket address (108 bytes on
Linux, 104 on macOS), Dingo puts the socket in a private directory under the
system temporary directory instead and prints its path at startup; set
`NODE_SOCKET_PATH` to that path.

Set `DINGO_BIN` to a `dingo` binary to run it instead of the pinned npm
release.
