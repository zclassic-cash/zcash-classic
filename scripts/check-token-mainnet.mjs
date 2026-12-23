// Asks Solana mainnet whether the layer's token transactions are well formed, with the real token and real holders
// standing in for the wallets. Simulation and reads only: nothing is signed, nothing is sent.
//   node scripts/check-token-mainnet.mjs [site]
import * as Z from "../core/stealth.mjs";
import * as T from "../core/tx.mjs";
import * as L from "../core/layer.mjs";
import { tokenCredited } from "../server/layer.mjs";

const SITE = (process.argv[2] || "https://www.zclassic-cash.com").replace(/\/$/, "");
const NODES = [process.env.SOLANA_RPC, "https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"].filter(Boolean);
let failed = 0;
const check = (ok, text) => { console.log((ok ? "ok   " : "FAIL ") + text); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function rpc(method, params) {
  let last = "no answer";
  for (let i = 0; i < 6; i++) {
    for (const url of NODES) {
      try {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15000) });
        const j = await r.json().catch(() => null);
        if (j && !j.error) return j.result;
        last = j?.error?.message || "HTTP " + r.status;
      } catch (e) { last = e.message; }
    }
    await wait(1200 * (i + 1));
  }
  throw new Error(method + ": " + last);
}
const simulate = async (msg, watch = []) => (await rpc("simulateTransaction", [T.toBase64(T.wire(msg)), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", ...(watch.length ? { accounts: { encoding: "jsonParsed", addresses: watch } } : {}) }])).value;
const b58 = (bytes) => Z.base58.encode(bytes);
const held = (account) => (account ? BigInt(account.data.parsed.info.tokenAmount.amount) : 0n);

// The layer as the site describes it: its vault, the token, the vault's token account.
const info = await (await fetch(SITE + "/api/layer")).json();
const t = info.token;
check(!!t && typeof t.mint === "string", "the layer carries a token: " + (t ? t.symbol + " " + t.mint : "none"));
if (!t) process.exit(1);
check(b58(T.tokenAccount(info.vault, t.mint)) === t.vaultAccount, "the vault's token account is the one derived from the vault and the mint: " + t.vaultAccount);

// The mint itself, read on Solana.
const mint = (await rpc("getAccountInfo", [t.mint, { encoding: "jsonParsed", commitment: "confirmed" }])).value;
const m = mint.data.parsed.info;
check(mint.owner === b58(T.TOKEN), "the mint belongs to the SPL Token program");
check(m.decimals === t.decimals, "it has " + m.decimals + " decimals, as the layer says");
check(m.mintAuthority === null && m.freezeAuthority === null, "nobody can mint more of it or freeze an account");

// Two real holders stand in for a depositor and for a wallet that receives an exit.
// Their names come from a public holder index (or from HOLDERS=a,b); what they hold is then read on Solana itself.
const named = process.env.HOLDERS ? process.env.HOLDERS.split(",") : ((await (await fetch("https://datapi.jup.ag/v1/holders/" + t.mint)).json()).holders || []).map((h) => h.address).slice(0, 30);
const derived = named.map((owner) => b58(T.tokenAccount(owner, t.mint)));
const infos = (await rpc("getMultipleAccounts", [derived, { encoding: "jsonParsed", commitment: "confirmed" }])).value;
const SYSTEM = "11111111111111111111111111111111";
const holders = [];
for (let i = 0; i < named.length; i++) {
  const info = infos[i]?.data?.parsed?.info; // only wallets that hold it in their own token account, the address this code derives
  if (!info || info.owner !== named[i] || info.mint !== t.mint || BigInt(info.tokenAmount.amount) < 10n * L.MIN_TOKEN_EXIT) continue;
  holders.push({ owner: named[i], account: derived[i], amount: BigInt(info.tokenAmount.amount) });
}
const owners = (await rpc("getMultipleAccounts", [holders.map((h) => h.owner), { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 0, length: 0 } }])).value;
const wallets = holders.filter((h, i) => owners[i] && owners[i].owner === SYSTEM && owners[i].lamports > 5_000_000);
check(wallets.length >= 2, wallets.length + " of the largest holders are plain wallets holding the token in their own token account (the address this code derives)");
const [alice, bob] = wallets;
const bh = (await rpc("getLatestBlockhash", [{ commitment: "finalized" }])).value;

// 1. entering: the wallet's token account pays the vault's, with the memo the operator reads.
//    The vault's token account is opened in the same simulation when it does not exist yet, so the transfer can be judged either way.
const me = Z.randomKeys(), pay = await Z.preparePayment(me.address, "tokens in");
const memo = L.tokenEnterMemo(pay.oneTimeAddress, pay.memo), amount = 5n * L.MIN_TOKEN_EXIT;
const before = held((await rpc("getMultipleAccounts", [[t.vaultAccount], { encoding: "jsonParsed", commitment: "confirmed" }])).value[0]);
const enter = [T.openTokenAccountIx(alice.owner, info.vault, t.mint), T.tokenTransferIx({ from: alice.account, mint: t.mint, to: t.vaultAccount, authority: alice.owner, amount, decimals: t.decimals }), T.memoIx(memo)];
let sim = await simulate(T.message(alice.owner, enter, bh.blockhash), [t.vaultAccount, alice.account]);
check(sim.err === null, "mainnet accepts the token transfer that enters the layer (" + sim.unitsConsumed + " compute units, memo of " + memo.length + " characters)" + (sim.err ? " " + JSON.stringify(sim.err) + " " + (sim.logs || []).slice(-3).join(" | ") : ""));
check(sim.err === null && held(sim.accounts[0]) - before === amount, "after it, the vault's token account holds exactly " + T.unitsToText(amount, t.decimals) + " " + t.symbol + " more");
check(sim.err === null && alice.amount - held(sim.accounts[1]) === amount, "and the depositor holds exactly that much less");
const seen = L.readTokenEnterMemo((sim.logs || []).join("\n"));
check(!!seen && seen.to === pay.oneTimeAddress && seen.hint === pay.memo, "the memo Solana logged reads back as the same one-time address and hint");
const hit = seen && (await Z.readPayment(seen.hint, me));
check(!!hit && hit.oneTimeAddress === seen.to && hit.note === "tokens in", "and the hint opens with the recipient's key only");

// The plain transfer alone, as the page sends it once the vault's token account is open.
const plain = T.message(alice.owner, enter.slice(1), bh.blockhash);
check(T.wire(plain).length < 1232, "the page's transaction is " + T.wire(plain).length + " bytes, under Solana's limit of 1232");
const local = info.mode === "dev"; // a local test layer has a throwaway vault that does not exist on mainnet
if (t.vaultAccountOpen && !local) { sim = await simulate(plain); check(sim.err === null, "mainnet accepts it as the page sends it, without the opening step"); }

// 2. the operator opens the vault's token account, paid by the key that writes block hashes.
const payer = local ? alice.owner : info.anchorPayer;
sim = await simulate(T.message(payer, [T.openTokenAccountIx(payer, info.vault, t.mint)], bh.blockhash), [t.vaultAccount]);
check(sim.err === null && sim.accounts[0]?.data?.parsed?.info?.owner === info.vault && sim.accounts[0].data.parsed.info.mint === t.mint, "mainnet accepts the opening of the vault's token account, paid by " + payer.slice(0, 8) + "…: it belongs to the vault and holds this token only" + (sim.err ? " " + JSON.stringify(sim.err) : ""));

// 3. exiting: tokens leave one token account for a wallet's own, signed by their owner, the fee paid by another key.
//    A real holder plays the vault, since nobody can sign for the vault here.
const exitId = b58(Z.publicOf(Z.randomKeys().s));
const exit = T.message(bob.owner, [T.tokenTransferIx({ from: alice.account, mint: t.mint, to: bob.account, authority: alice.owner, amount: L.MIN_TOKEN_EXIT, decimals: t.decimals }), T.memoIx(L.EXIT_PREFIX + exitId)], bh.blockhash);
check(exit.signers.length === 2 && b58(exit.signers[0]) === bob.owner && b58(exit.signers[1]) === alice.owner, "an exit carries two signatures: the fee payer first, then the owner of the tokens");
sim = await simulate(exit, [bob.account]);
check(sim.err === null && held(sim.accounts[0]) - bob.amount === L.MIN_TOKEN_EXIT, "mainnet accepts the smallest token exit, and the wallet receives it whole (" + T.unitsToText(L.MIN_TOKEN_EXIT, t.decimals) + " " + t.symbol + ")");
// a wrong token is refused by the token program itself
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
sim = await simulate(T.message(alice.owner, [T.tokenTransferIx({ from: alice.account, mint: USDC, to: bob.account, authority: alice.owner, amount: 1n, decimals: 6 })], bh.blockhash));
check(sim.err !== null, "naming another token in the transfer is refused by Solana");
// and a wallet without a token account cannot be the target (the operator refuses such an exit before it is sealed)
const nobody = b58(Z.publicOf(Z.randomKeys().s));
const there = (await rpc("getAccountInfo", [b58(T.tokenAccount(nobody, t.mint)), { commitment: "confirmed", encoding: "base64", dataSlice: { offset: 0, length: 0 } }])).value;
check(there === null, "a wallet that never held the token has no token account, which is what the operator checks before sealing an exit");

// 4. reading a real token transfer the way the operator does
let read = false;
for (const h of wallets.slice(0, 4)) {
  const sigs = await rpc("getSignaturesForAddress", [h.account, { limit: 8, commitment: "finalized" }]);
  for (const s of sigs.filter((x) => !x.err)) {
    const tx = await rpc("getTransaction", [s.signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);
    if (!tx) continue;
    const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
    const byHand = (list, i) => BigInt((list || []).find((b) => b.accountIndex === i && b.mint === t.mint)?.uiTokenAmount.amount || "0");
    for (const b of tx.meta.postTokenBalances || []) {
      if (b.mint !== t.mint) continue;
      const delta = byHand(tx.meta.postTokenBalances, b.accountIndex) - byHand(tx.meta.preTokenBalances, b.accountIndex);
      if (delta > 0n) { check(tokenCredited(tx, keys[b.accountIndex], t.mint) === delta, "a real transfer read back: " + s.signature.slice(0, 12) + "… added " + T.unitsToText(delta, t.decimals) + " " + t.symbol + " to " + keys[b.accountIndex].slice(0, 8) + "…"); read = true; break; }
    }
    if (read) break;
    await wait(300);
  }
  if (read) break;
}
check(read, "found a finalized transaction that added the token to an account, and counted it the way the operator does");

console.log(failed ? "\n" + failed + " check(s) failed." : "\nAll checks passed. Nothing was sent.");
process.exit(failed ? 1 : 0);
