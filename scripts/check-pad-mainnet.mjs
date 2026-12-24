// Asks Solana mainnet whether every transaction of the launchpad is well formed. Nothing is signed and nothing is sent:
// each transaction is rehearsed by a node on the chain's current state, with public addresses standing in for the wallets.
//   node scripts/check-pad-mainnet.mjs
import { padChain, STAND_IN_PLATFORM, POOL_CONFIG, TERMS, addressOf } from "../server/pad-chain.mjs";
import { NODES } from "../server/app.mjs";
import { enterMemo } from "../core/layer.mjs";
import { burnWords, readBurnWords } from "../server/pad.mjs";
import { randomBytes } from "node:crypto";

const chain = padChain({ urls: [process.env.SOLANA_RPC, ...NODES].filter(Boolean) });
let failed = 0;
const check = (ok, what) => { console.log((ok ? "  ok   " : "  FAIL ") + what); if (!ok) failed++; };
const sol = (n) => (Number(n) / 1e9).toFixed(6) + " SOL";
const pause = (ms) => new Promise((go) => setTimeout(go, ms));
const list = async (query) => ((await (await fetch("https://launch-mint-v1.raydium.io/get/list?size=40&includeNsfw=false&" + query)).json()).data.rows || []);

// A wallet with SOL stands in for the launcher. Any well-funded public address does: it never signs.
let rich = "";
for (const a of (process.env.STAND_IN || "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9,9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM,H8sMJSCQxfKiFTCfDR3DUMLPwcRbM61LGFJ8N4dK3WjS").split(",")) {
  if ((await chain.balance(a).catch(() => 0n)) > 3_000_000_000n) { rich = a; break; }
}
check(!!rich, "a funded public address stands in for the launcher (" + rich.slice(0, 6) + "…)");

console.log("\nPlatform");
{
  const built = await chain.buildPlatform({ admin: rich, name: "Zcash Classic", web: "https://example.org", img: "https://example.org/icon.png" });
  const r = await chain.rehearse(built.tx, rich);
  check(r.ok, "LaunchLab accepts the platform: 1% to the creator wallet, 0.25% to the platform, liquidity burned at graduation (" + (r.ok ? sol(r.cost) : r.logs.join(" | ")) + ")");
  check(built.platformId === chain.platformOf(rich), "the platform's address is the one derived from its admin");
  const stand = await chain.platform(STAND_IN_PLATFORM);
  check(!!stand && stand.name.length > 0, "an existing platform is read from Solana (" + (stand && stand.name) + ")");
}

console.log("\nLaunch");
const coinWallet = addressOf(randomBytes(32)), mint = addressOf(randomBytes(32));
for (const firstBuy of [0n, 200_000_000n]) {
  const built = await chain.buildLaunch({ payer: rich, mint, coinWallet, platformId: STAND_IN_PLATFORM, name: "Rehearsal", symbol: "TRY", uri: "https://example.org/api/pad/meta/000000000000.json", firstBuy, reserve: 6_000_000n });
  const size = built.tx.serialize().length;
  const r = await chain.rehearse(built.tx, rich);
  check(r.ok, "a launch " + (firstBuy ? "with a first buy of " + sol(firstBuy) : "with no first buy") + " runs on mainnet: " + size + " bytes, " + r.units + " units, cost " + (r.ok ? sol(r.cost) : r.why + " " + r.logs.join(" | ")));
  check(size <= 1232, "it fits in one transaction");
  await pause(900);
}

console.log("\nReading coins");
const fresh = await list("sort=lastTrade&mintType=default");
const onCurve = await chain.coins(fresh.slice(0, 25).map((r) => r.mint));
const curveCoins = Object.values(onCurve).filter((c) => c.stage === "curve");
check(curveCoins.length > 0, curveCoins.length + " coins read on their curve");
const sample = curveCoins.find((c) => BigInt(c.raised) > 1_000_000_000n) || curveCoins[0];
check(sample.price > 0 && BigInt(sample.circulating) > 0n && BigInt(sample.heldByCurve) > 0n, "price, circulating supply and what the curve still holds are read (" + sample.mint.slice(0, 6) + "… raised " + sol(sample.raised) + ")");
check(BigInt(sample.supply) - BigInt(sample.heldByCurve) === BigInt(sample.circulating), "circulating = supply − what the curve holds");

console.log("\nTrades on a curve");
{
  const q = await chain.quote({ mint: sample.mint, side: "buy", amount: "100000000" });
  check(BigInt(q.receive) > 0n, "a buy of 0.1 SOL is quoted by the program's own formula");
  const built = await chain.buildTrade({ owner: rich, mint: sample.mint, side: "buy", amount: "100000000" });
  const r = await chain.rehearse(built.tx, rich);
  check(r.ok, "the buy runs on mainnet (" + (r.ok ? "cost " + sol(r.cost) : r.why + " " + r.logs.join(" | ")) + ")");
}
await pause(900);
// A real holder stands in for the seller and for the burner.
let holder = null;
for (const c of [sample, ...curveCoins].slice(0, 6)) {
  const named = ((await (await fetch("https://datapi.jup.ag/v1/holders/" + c.mint)).json().catch(() => ({}))).holders || []).map((h) => h.address).slice(0, 12);
  if (!named.length) continue;
  const h = (await chain.holdings(named, c.mint)).find((x) => x.system && x.units > 2_000_000n && x.lamports > 5_000_000n);
  if (h) { holder = { owner: h.owner, coin: c, units: h.units }; break; }
  await pause(700);
}
check(!!holder, "a real holder of a curve coin was found to stand in for a seller");
if (holder) {
  const amount = (holder.units / 10n).toString();
  const built = await chain.buildTrade({ owner: holder.owner, mint: holder.coin.mint, side: "sell", amount });
  const r = await chain.rehearse(built.tx, holder.owner);
  check(r.ok, "a sell of a tenth of the holder's coins runs on mainnet (" + (r.ok ? "receives about " + sol(built.quote.receive) : r.why + " " + r.logs.join(" | ")) + ")");

  console.log("\nBurn");
  const words = burnWords("a1b2c3d4e5f6", addressOf(randomBytes(32)), "zcc:1:" + Buffer.from(randomBytes(120)).toString("base64url"));
  const burn = await chain.buildBurn({ owner: holder.owner, mint: holder.coin.mint, amount, words });
  const rb = await chain.rehearse(burn.tx, holder.owner);
  check(rb.ok, "a burn with the launchpad's memo runs on mainnet (" + words.length + " characters of memo, " + (rb.ok ? rb.units + " units" : rb.why + " " + rb.logs.join(" | ")) + ")");
  check(readBurnWords(words).coin === "a1b2c3d4e5f6", "the memo is read back");
}

console.log("\nCreator fees into the layer");
const vault = "HtMLXYq2BHgpcrCJfKH8V6DpdmEk1XneRr7ncrJZMqF6";
{
  const withFees = curveCoins.filter((c) => BigInt(c.feesWaiting) > 2_000_000n).sort((a, b) => Number(BigInt(b.feesWaiting) - BigInt(a.feesWaiting)));
  let done = false;
  for (const c of withFees.slice(0, 4)) {
    const wallet = await chain.balance(c.creator);
    if (wallet < 3_000_000n) continue;
    const built = await chain.buildSweep({ wallet: c.creator, coin: c, to: vault, words: enterMemo(addressOf(randomBytes(32))), floor: wallet, least: 1_000_000n });
    const r = built ? await chain.rehearse(built.tx, c.creator) : { ok: false, why: "the claim could not be rehearsed", logs: [] };
    check(r.ok, "claim from the curve, unwrap, send to the layer's vault with its memo: one transaction, as the real creator of " + c.mint.slice(0, 6) + "… (" + sol(c.feesWaiting) + " waiting, " + (r.ok ? sol(built.lamports) + " sent to the vault" : r.why + " " + r.logs.join(" | ")) + ")");
    if (r.ok) check(built.lamports <= BigInt(c.feesWaiting) && built.lamports > (BigInt(c.feesWaiting) * 9n) / 10n, "what is sent is what the claim brought, less the network fee");
    done = true; break;
  }
  if (!done) check(false, "no curve coin with fees waiting and a funded creator was found to rehearse the claim");
}
await pause(900);
{
  const graduated = await list("sort=new&mintType=graduated");
  const read = await chain.coins(graduated.slice(0, 30).map((r) => r.mint));
  const pools = Object.values(read).filter((c) => c.raydiumPool);
  check(pools.length > 0, pools.length + " graduated coins read in their Raydium pool, with a price");
  const withFees = pools.filter((c) => BigInt(c.feesWaiting) > 1_000_000n).sort((a, b) => Number(BigInt(b.feesWaiting) - BigInt(a.feesWaiting)));
  let done = false;
  for (const c of withFees.slice(0, 5)) {
    const creator = c.raydiumPool.creator, wallet = await chain.balance(creator);
    if (wallet < 6_000_000n) continue;
    const built = await chain.buildSweep({ wallet: creator, coin: c, to: vault, words: enterMemo(addressOf(randomBytes(32))), floor: wallet, least: 1_000_000n });
    const r = built ? await chain.rehearse(built.tx, creator) : { ok: false, why: "the claim could not be rehearsed", logs: [] };
    check(r.ok, "the same from a Raydium pool, after graduation, as the pool's real creator, for " + c.mint.slice(0, 6) + "… (" + sol(c.feesWaiting) + " counted by the pool, " + (r.ok ? sol(built.lamports) + " sent to the vault" : r.why + " " + r.logs.join(" | ")) + ")");
    done = true; break;
  }
  if (!done) console.log("  note  no graduated coin with pool fees waiting and a funded creator in this sample: the pool claim was not rehearsed");
}

console.log("\nSettings");
check(TERMS.creatorRate === 10_000 && TERMS.platformRate === 2_500, "1% to the coin's creator wallet, 0.25% to the platform");
{
  const cfg = (await (await fetch("https://api-v3.raydium.io/main/cpmm-config")).json()).data.find((c) => c.id === POOL_CONFIG);
  check(!!cfg && cfg.creatorFeeRate === 10_000 && cfg.tradeFeeRate === 2_500, "the Raydium pool setting used after graduation pays 1% to the creator and 0.25% to the pool");
}

console.log(failed ? "\n" + failed + " check(s) failed." : "\nAll checks passed. Nothing was sent.");
process.exit(failed ? 1 : 0);
