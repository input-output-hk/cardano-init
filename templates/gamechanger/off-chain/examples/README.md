# GameChanger Gift Card

Lock ADA in a Cardano contract and redeem it by burning the gift token.
GameChanger Wallet builds, signs and submits each transaction after your
approval.

- [GameChanger docs](https://gamechangerfinance.github.io/gamechanger.wallet/)
- [GCScript skill for coding agents](https://github.com/GameChangerFinance/gcscript-dsl-skill)
- [Official Cardano faucet](https://docs.cardano.org/cardano-testnet/tools/faucet/)
- [GameChanger Finance](https://gamechanger.finance/)

> **This directory is optional.** `examples/` holds the integration examples,
> this guide and its screenshots.

## How it works

A **GCScript** is a small JSON program that tells the wallet what to do: read
your address, build a transaction, sign it, submit it. A GCScript written for a
dapp is called an **intent**. This project has two, in `src/intents/`: `create`
and `redeem`.

1. The dapp (here the CLI, or the React and HTML examples) packs an intent into
   a wallet link or QR code.
2. You open it in GameChanger Wallet. The wallet shows what the intent asks
   for, picks the coins, fees and collateral, and builds the transaction.
3. After you approve, the wallet signs and submits it, then sends the results
   (here, the gift receipt) back to the dapp's return URL.

In many cases the dapp never sees your keys, and you don't need to connect a
wallet first (see [NeonSoup DEX Incognito Mode](https://neonsoup.trade/)).

Why this matters:

- **Open, inspectable dapps.** Intents are plain JSON. Anyone can read, review
  and diff exactly what a dapp asks the wallet to do: in this repo, in GCScript
  Studio, or in the wallet before signing.
- **You stay in control.** The dapp only suggests. The wallet builds, signs and
  submits only after you approve.
- **No wallet SDK to install.** A link, QR code or button is enough, so a
  website, server, script or small device can launch an intent.
- **One source, many front ends.** The same two intents generate the React,
  HTML, button, Express, link and QR examples.
- **Many wallet types.** GameChanger can bridge browser extension, hardware and
  seed phrase wallets, among others.

## Layout

```
off-chain/
├── src/intents/*.gcscript.jsonc   # the two intents: edit these
├── src/contract.ts                # Gift Card library (browser-safe)
├── src/node.ts                    # Node helpers: .env, network, provider
├── src/cli.ts                     # the CLI behind the Justfile
├── dist/                          # built library and dist/intents/*.gcscript.json
├── data/                          # your saved gifts (kept by just clean)
└── examples/                      # optional: this guide and the examples
    ├── generate.ts                # writes examples/dist/
    └── dist/                      # React, HTML, QR, Studio… (generated)
```

## Quick start

From the generated project root:

```sh
just build
just -f off-chain/Justfile wallet
```

`just build` compiles the on-chain validators, then builds the off-chain
intents, the library and the examples. The CLI prints the next step at the end
of every command.

![Scaffolding a project with cardano-init, then just build](screenshots/1-scaffold-and-build.webp)

Open the GameChanger link printed by `wallet`. Create a wallet if you do not
have one. On Preprod, use the GameChanger airdrop to get test ADA. Approve
sharing your public address and return to the terminal. The address is saved in
`off-chain/.env`, so then run `just -f off-chain/Justfile create`, and
`just -f off-chain/Justfile redeem` once it is confirmed. Each command prints
the next step.

The full journey takes three commands: connect the wallet, lock a gift, then
redeem it. Each wallet link opens GameChanger, where you review and approve.

![wallet, create and redeem in the terminal](screenshots/2-wallet-create-redeem.webp)

After you approve, the wallet shows **Done!** and returns the result to your
terminal. The exported JSON is the receipt the CLI saves and checks on chain.

![GameChanger Wallet after approving Redeem](screenshots/4-wallet-done.webp)

Set your provider in `off-chain/.env`. Create a Blockfrost port on
[Demeter](https://console.demeter.run/) for your network and paste its key:

```dotenv
DEMETER_API_KEY=
```

Demeter keys are per network: use a Preprod key on Preprod and a Mainnet key
on Mainnet. To use another Blockfrost-compatible API instead, such as
self-hosted [Dandelion Lite](https://github.com/GameChangerFinance/dandelion-lite),
set `BLOCKFROST_URL` to its full `/blockfrost/api/v0/` URL; it then takes
precedence over `DEMETER_API_KEY`. Add `BLOCKFROST_PROJECT_ID` only if that
endpoint needs a key. See [Demeter's Blockfrost guide](https://demeter.run/docs/blockfrost).

The root `.env` selects the network. GameChanger supports Preprod and Mainnet.
`cardano-init` writes Preview, so the first `just build` switches it to Preprod
and prints a note. The Aiken gift card does not depend on the network. For
Mainnet, set `CARDANO_NETWORK=mainnet` and run `just build`. Mainnet uses real
ADA.

To request official Preprod test ADA, run `just -f off-chain/Justfile faucet`.
Set `CARDANO_FAUCET_API_KEY` for direct CLI requests.
Without a key, the command links to the official form and prints the address
to paste. Wait for funds to arrive before running Create.

```sh
just -f off-chain/Justfile help
```

`help` lists every command. `studio` prints the online IDE link, and `outputs`
serves the examples page on your computer.

![help, studio and outputs](screenshots/3-help-studio-outputs.webp)

Use `create <name> <ADA> [wallet-address]` for a different gift, for example
`create MyGift 10`. Use `redeem <name>` when you have several gifts. If a
transaction is still confirming, run `status` before retrying. Inside
`off-chain/`, the short form works too: `just create`. Receipts live in ignored
`off-chain/data/` and survive `just clean`. If Create fails, check that no draft
or pending transaction in your wallet is using the same UTxO.

## Use the library

The package exports a custom Gift Card library written for cardano-init. It is
not generated from the intents; it wraps the built ones. Import it from a
browser or a Node app:

```ts
import { GiftCardContract } from "<project>-off-chain";

const contract = new GiftCardContract({ network: "preprod" });
const intent = contract.createGiftCard("MyGift", { txHash, outputIndex }, 10_000_000n);
const url = await contract.toUrl(intent, "https://your.app/return");
```

Pass a wallet UTxO picked by your provider as `{ txHash, outputIndex }`. The
wallet returns the receipt to your URL; decode it with `contract.decodeResult`.
Node apps can read the project `.env` with
`createGiftCardContractFromEnv()` from `<project>-off-chain/node`.

## Edit and explore

- `just -f off-chain/Justfile studio` prints the editable GCScript Studio link.
- `just -f off-chain/Justfile outputs` serves the examples index. Start with
  React or Studio. Static examples need real parameters to work in the wallet.
- `examples/dist/` holds React, HTML, dependency-free HTML, buttons, Express
  examples, wallet URLs, QR codes, GCScript and Studio files, plus a readable
  copy of the library. Studio also generates the GC formats.

The examples page from `outputs`. Interactive examples capture the values they
need at runtime. Static ones embed fixed example values.

![Gift Card integration examples page](screenshots/5-outputs-index.webp)

The React example is a small dapp: pick Create or Redeem, check the values,
then press **Continue** to open the wallet.

![React example](screenshots/6-react-example.webp)

GCScript Studio opens both intents as an editable project, with code and visual
blocks side by side. The highlighted constants come from the on-chain blueprint.

![Both intents in GCScript Studio](screenshots/7-gcscript-studio.webp)

Edit the two JSONC intents in `src/intents/` and run `just build`. Build uses
`../blueprint/plutus.json` when available and bundles the standard Aiken
validators for standalone use. Keep the `BLUEPRINT CONSTANTS` markers: build
refreshes the scripts between them.

### Change the on-chain code

With an on-chain tool, for example
`cardano-init --name gc-gift-card --on-chain aiken --off-chain gamechanger`,
edit `on-chain/validators/` and run `just build` from the project root. It
rebuilds `blueprint/plutus.json`, then copies the new scripts into the intents,
the library and the examples. `just -f on-chain/Justfile build` alone does not
update the off-chain side. Gifts you already created keep their old scripts.

Run `just test` to check the intents, the library, the CLI, the examples and
simulated wallet and provider responses. Run Create and Redeem in a funded
Preprod wallet to see the full journey on chain.

Give your coding agent the GCScript skill:

```sh
npx skills add GameChangerFinance/gcscript-dsl-skill --skill gcscript-dsl
```
