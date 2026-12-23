// Asks Solana mainnet to run our transactions in simulation. Nothing is sent, nothing is signed by a wallet.
//   1. a payment to a private address, from a public address that holds SOL (signature check off: we do not have its key)
//   2. the collection out of a one-time address, with the signature check ON: the cluster itself verifies the scalar signature
//   3. the same collection with one bit of the signature flipped: the cluster must refuse it
// Run: node scripts/check-mainnet.mjs [rpc]
import * as Z from "../core/stealth.mjs";
import * as T from "../core/tx.mjs";

const RPC = process.argv[2] || process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
const RICH = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"; // any public address with a few SOL; only read, never signed for
let id = 0, bad = 0;
async function rpc(method, params = []) {
  for (let i = 0; ; i++) {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const j = await r.json().catch(() => ({ error: { message: "HTTP " + r.status } }));
    if (!j.error) return j.result;
    if (i >= 4 || !/429|Too many|limit/i.test(JSON.stringify(j.error))) throw new Error(method + ": " + JSON.stringify(j.error));
    await new Promise((s) => setTimeout(s, 2000 * (i + 1)));
  }
}
const say = (ok, text) => { if (!ok) bad++; console.log((ok ? "  ok   " : "  FAIL ") + text); };
const blockhash = async () => (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;

const bob = Z.randomKeys();
const pay = await Z.preparePayment(bob.address, "mainnet simulation");
const held = BigInt((await rpc("getBalance", [RICH])).value);
say(held > 30_000_000n, "the public test address holds " + T.lamportsToSol(held) + " SOL");

// 1 · payment
const msg = T.paymentMessage({ from: RICH, oneTime: pay.oneTime, lamports: 20_000_000n, memo: pay.memo, blockhash: await blockhash() });
const sim = (await rpc("simulateTransaction", [T.toBase64(T.wire(msg)), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [pay.oneTimeAddress, Z.REGISTRY_ADDRESS] } }])).value;
say(sim.err === null, "payment runs on mainnet" + (sim.err ? ": " + JSON.stringify(sim.err) + " " + (sim.logs || []).slice(-3).join(" | ") : " (" + sim.unitsConsumed + " compute units)"));
say(sim.accounts?.[0]?.lamports === 20_000_000, "the one-time address ends with 0.02 SOL");
say(!sim.accounts?.[1] || sim.accounts[1].lamports === 0, "the registry address stays empty: it is only listed");
say((sim.logs || []).some((l) => l.includes("Memo") && l.includes("zcc:1:")), "the memo program logged the payment memo");

// The recipient finds it from the memo alone.
const hit = await Z.readPayment(pay.memo, Z.decodeViewKey(bob.viewKey));
say(hit && hit.oneTimeAddress === pay.oneTimeAddress && hit.note === "mainnet simulation", "the viewing key recognises the payment and reads the note");

// 2 · collection, signature verified by the cluster
const out = T.collectTransaction({ scalar: Z.oneTimeScalar(bob.s, hit.tweak), to: RICH, balance: 20_000_000n, blockhash: await blockhash() });
const opts = { encoding: "base64", sigVerify: true, commitment: "confirmed" };
const good = (await rpc("simulateTransaction", [T.toBase64(out.bytes), opts])).value;
const goodErr = JSON.stringify(good.err);
say(!/Signature/i.test(goodErr), "mainnet accepts the one-time signature (it then stops for the expected reason: " + goodErr + ")");
say(/AccountNotFound|InsufficientFundsForFee|InvalidAccountForFee/.test(goodErr), "the only objection is that this address holds nothing, which is true: nothing was sent");

// 3 · a forged signature
const forged = out.bytes.slice();
forged[10] ^= 1;
let forgedErr;
try { forgedErr = JSON.stringify((await rpc("simulateTransaction", [T.toBase64(forged), opts])).value.err); } catch (e) { forgedErr = String(e.message); }
say(/Signature|signature/.test(forgedErr), "a forged signature is refused: " + forgedErr.slice(0, 110));

// The registry's history is readable the way the site reads it.
const rows = await rpc("getSignaturesForAddress", [Z.REGISTRY_ADDRESS, { limit: 5 }]);
say(Array.isArray(rows), "registry history readable (" + rows.length + " recent entries) at " + Z.REGISTRY_ADDRESS);

console.log(bad ? "\n" + bad + " check(s) failed" : "\nall checks passed, nothing was sent");
process.exit(bad ? 1 : 0);
