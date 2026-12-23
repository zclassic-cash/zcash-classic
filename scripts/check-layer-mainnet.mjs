// Asks Solana mainnet whether the layer's three kinds of Solana transactions are well formed,
// and reads real history the way the operator does. Simulation and reads only: nothing is sent.
import * as Z from "../core/stealth.mjs";
import * as T from "../core/tx.mjs";
import * as L from "../core/layer.mjs";
import { solanaNode, credited } from "../server/layer.mjs";

const RPC = process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
const STAND_IN = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"; // a public address that holds SOL; it plays the payer. Nothing is signed for it.
const node = solanaNode(RPC);
let failed = 0;
const check = (ok, text) => { console.log((ok ? "ok   " : "FAIL ") + text); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function rpc(method, params) {
  for (let i = 0; ; i++) {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = await r.json().catch(() => null);
    if (j && !j.error) return j.result;
    if (i >= 4) throw new Error(method + ": " + (j?.error?.message || "HTTP " + r.status));
    await wait(1500 * (i + 1));
  }
}
const simulate = async (msg) => (await rpc("simulateTransaction", [T.toBase64(T.wire(msg)), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }])).value;
const fresh = () => Z.base58.encode(Z.publicOf(Z.randomKeys().s));

const bh = await node.blockhash();
check(typeof bh.blockhash === "string" && Number.isInteger(bh.lastValidBlockHeight), "a finalized blockhash, valid until block " + bh.lastValidBlockHeight);
const height = await node.height();
check(Number.isInteger(height) && height <= bh.lastValidBlockHeight, "finalized block height " + height);

// 1. entering: a transfer to the vault with the memo the operator reads
const me = Z.randomKeys(), pay = await Z.preparePayment(me.address, "entry"), vault = fresh();
const memo = L.enterMemo(pay.oneTimeAddress, pay.memo);
let sim = await simulate(T.message(STAND_IN, [T.transferIx(STAND_IN, vault, 10_000_000n), T.memoIx(memo)], bh.blockhash));
check(sim.err === null, "mainnet accepts the transfer that enters the layer (" + sim.unitsConsumed + " compute units, memo of " + memo.length + " characters)");
const seen = L.readEnterMemo((sim.logs || []).join("\n"));
check(!!seen && seen.to === pay.oneTimeAddress && seen.hint === pay.memo, "the memo Solana logged reads back as the same one-time address and hint");
const hit = seen && (await Z.readPayment(seen.hint, me));
check(!!hit && hit.oneTimeAddress === seen.to, "and the hint opens with the recipient's key");

// 2. exiting: the vault pays a Solana address, less the network fee
const exitId = Z.base58.encode(Z.publicOf(Z.randomKeys().s)), home = fresh();
sim = await simulate(T.message(STAND_IN, [T.transferIx(STAND_IN, home, L.MIN_EXIT - L.EXIT_FEE), T.memoIx(L.EXIT_PREFIX + exitId)], bh.blockhash));
check(sim.err === null, "mainnet accepts the smallest exit payment, to an address that never existed (" + T.lamportsToSol(L.MIN_EXIT - L.EXIT_FEE) + " SOL)");

// 3. anchoring: a memo alone, paid by the anchor key
sim = await simulate(T.message(STAND_IN, [T.memoIx(L.ANCHOR_PREFIX + "12:" + L.chainOf(vault))], bh.blockhash));
check(sim.err === null, "mainnet accepts the memo that writes a block hash (" + sim.unitsConsumed + " compute units)");

// 4. reading history the way the operator does
const rows = await node.incoming(STAND_IN, "");
check(Array.isArray(rows) && rows.length > 0 && rows.every((r) => r.skip), "read " + rows.length + " finalized transactions of a busy address; none carries an entry memo, none is counted");
const sample = rows[rows.length - 1].signature;
const st = await node.status(sample);
check(st && st.confirmationStatus === "finalized", "its newest transaction is reported finalized");
let tx = null;
for (const r of rows.slice(-12).reverse()) {
  const t = await rpc("getTransaction", [r.signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);
  if (t && !t.meta.err && t.meta.postBalances.some((b, i) => b > t.meta.preBalances[i])) { tx = t; break; }
  await wait(400);
}
if (tx) {
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  const i = tx.meta.postBalances.findIndex((b, n) => b > tx.meta.preBalances[n]);
  check(credited(tx, keys[i]) === BigInt(tx.meta.postBalances[i] - tx.meta.preBalances[i]), "a real transaction credits " + credited(tx, keys[i]) + " lamports to " + keys[i].slice(0, 6) + "…, read from its balances");
  check(credited(tx, keys[0]) === 0n, "and credits nothing to its fee payer");
} else console.log("     (no recent transaction with a credit to compare; skipped)");
check((await node.balance(STAND_IN)) > 0n, "balances are readable");

console.log(failed ? "\n" + failed + " check(s) failed." : "\nAll checks passed. Nothing was sent.");
process.exit(failed ? 1 : 0);
