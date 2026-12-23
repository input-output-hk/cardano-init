// Pays lovelace from the Dingo devnet faucet to an address. This is the
// devnet's DEVNET_FUND_SCRIPT: off-chain tests run
// `node <this file> <address> <lovelace>` to fund a throwaway wallet.
//
//   node scripts/fund.mjs <address> <lovelace>
//
// Prints the transaction hash. `dingo devnet` answers only once the payment is
// in a block, so the address can be queried as soon as this returns.
// DINGO_FAUCET_URL overrides the faucet's address.
const faucetUrl = process.env.DINGO_FAUCET_URL ?? "http://127.0.0.1:3010/fund";

const [address, lovelace] = process.argv.slice(2);
if (!address || !/^[0-9]+$/.test(lovelace ?? "")) {
  console.error("usage: node scripts/fund.mjs <address> <lovelace>");
  process.exit(2);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// 503 means the node is not ready yet or an earlier request was cancelled
// ahead of this one; nothing was spent, so asking again is safe. A refused
// connection means the devnet is still starting.
const deadline = Date.now() + 120000;
for (;;) {
  let res;
  try {
    res = await fetch(faucetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address, lovelace }),
      signal: AbortSignal.timeout(180000),
    });
  } catch (err) {
    if (Date.now() > deadline) {
      console.error(`fund: the faucet at ${faucetUrl} is unreachable: ${err.cause?.message ?? err.message}`);
      process.exit(1);
    }
    await sleep(1000);
    continue;
  }
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { error: text };
  }
  if (res.ok) {
    console.log(body.tx_hash);
    process.exit(0);
  }
  if (res.status !== 503 || Date.now() > deadline) {
    console.error(`fund: the faucet answered ${res.status}: ${body.error ?? text}`);
    process.exit(1);
  }
  await sleep(1000);
}
