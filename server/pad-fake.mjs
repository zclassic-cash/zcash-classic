// A stand-in for Solana and Raydium LaunchLab, for the tests and for the local server. It keeps curves, wallets and fee boxes
// in memory and answers with the same shapes as server/pad-chain.mjs. Nothing here touches a network.
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { base58 } from "@scure/base";

const te = new TextEncoder();
const START = { virtualA: 1_073_025_605_596_382n, virtualB: 30_000_852_951n, minted: 1_000_000_000_000_000n, forSale: 793_100_000_000_000n, target: 85_000_000_000n };
const RATES = { total: 15_000n, creator: 10_000n }; // millionths of the SOL side of a trade
const LAUNCH_COST = 15_400_000n, FEE = 12_000n;
export const fakeAddressOf = (seed) => base58.encode(ed25519.getPublicKey(Uint8Array.from(seed)));
const isAddress = (s) => { try { return typeof s === "string" && base58.decode(s).length === 32; } catch { return false; } };

export function fakePadChain({ onVault = () => {}, rich = false } = {}) {
  let world = { platforms: new Map(), wallets: new Map(), pools: new Map(), boxes: new Map(), platformBox: 0n, sent: new Map(), burns: new Map() };
  let clock = 1000, serial = 0;
  const failure = (code, message) => Object.assign(new Error(message), { code });
  const lamportsOf = (w, address) => (w.wallets.has(address) ? w.wallets.get(address) : rich ? 10_000_000_000n : 0n);
  const move = (w, address, delta) => { const next = lamportsOf(w, address) + delta; if (next < 0n) throw failure("poor", "This wallet does not hold enough for this."); w.wallets.set(address, next); };
  const tokensOf = (pool, owner) => pool.tokens.get(owner) || 0n;
  const platformOf = (admin) => base58.encode(sha256(te.encode("platform:" + admin)));

  function shape(mint, p) {
    const held = p.stage === "curve" ? START.forSale - p.realA + (p.minted - START.forSale) : 0n, burned = p.minted - p.supply;
    const a = START.virtualA - p.realA, b = START.virtualB + p.realB;
    const price = (Number(b) / Number(a)) * 1e6 / 1e9;
    return {
      mint, curvePool: "pool-" + mint.slice(0, 8), stage: p.stage, creator: p.creator, platform: p.platform, decimals: 6, tokenProgram: "token",
      minted: p.minted.toString(), supply: p.supply.toString(), burned: burned.toString(), heldByCurve: held.toString(), circulating: (p.supply - held).toString(),
      raised: p.realB.toString(), target: START.target.toString(), sold: p.realA.toString(), forSale: START.forSale.toString(),
      feesWaiting: (world.boxes.get(p.creator) || 0n).toString(), price, marketCap: price * Number(p.supply) / 1e6,
      ...(p.stage === "pool" ? { raydiumPool: { id: "raydium-" + mint.slice(0, 8), creator: p.creator, solFirst: true } } : {}),
    };
  }
  function priced(mint, side, amount) {
    const p = world.pools.get(mint);
    if (!p) throw failure("no-coin", "This coin has no curve on Solana.");
    if (p.stage !== "curve") throw failure("left-curve", "This coin left its curve. It trades in its Raydium pool now.");
    let value; try { value = BigInt(String(amount)); } catch { value = 0n; }
    if (value <= 0n) throw failure("bad-amount", "The amount must be above zero.");
    if (side === "buy") {
      let pay = value, net = pay - (pay * RATES.total) / 1_000_000n;
      const room = START.target - p.realB;
      if (net > room) { net = room; pay = (net * 1_000_000n) / (1_000_000n - RATES.total) + 1n; }
      const out = ((START.virtualA - p.realA) * net) / (START.virtualB + p.realB + net);
      return { side, mint, pay: pay.toString(), receive: out.toString(), capped: pay < value, toCreatorWallet: ((pay * RATES.creator) / 1_000_000n).toString(), feeRate: 0.015, net };
    }
    if (side === "sell") {
      const gross = ((START.virtualB + p.realB) * value) / (START.virtualA - p.realA + value);
      if (gross > p.realB) throw failure("bad-amount", "The curve does not hold that much.");
      return { side, mint, pay: value.toString(), receive: (gross - (gross * RATES.total) / 1_000_000n).toString(), toCreatorWallet: ((gross * RATES.creator) / 1_000_000n).toString(), feeRate: 0.015, gross };
    }
    throw failure("bad-side", "A trade is a buy or a sell.");
  }
  // Applies one transaction to a world. The same code serves a rehearsal (on a copy) and the real thing.
  function run(w, tx) {
    const keep = world; world = w;
    try {
      if (tx.kind === "platform") { move(w, tx.admin, -2_773_000n); w.platforms.set(tx.platformId, { id: tx.platformId, name: tx.name, web: tx.web, platformRate: 2500, creatorRate: 10_000, poolConfig: "pool-config", claimWallet: tx.admin, liquidityBurned: 1 }); }
      else if (tx.kind === "launch") {
        if (w.pools.has(tx.mint)) throw failure("exists", "This coin already exists.");
        if (!(tx.signed || []).includes(tx.mint)) throw failure("unsigned", "The coin's own key did not sign.");
        move(w, tx.payer, -(LAUNCH_COST + tx.reserve)); w.wallets.set(tx.coinWallet, tx.reserve); // a wallet that never existed holds exactly what the launch sends it
        w.pools.set(tx.mint, { creator: tx.coinWallet, platform: tx.platformId, realA: 0n, realB: 0n, minted: START.minted, supply: START.minted, stage: "curve", tokens: new Map(), name: tx.name });
        if (tx.firstBuy > 0n) trade(w, { owner: tx.payer, mint: tx.mint, side: "buy", amount: tx.firstBuy });
      }
      else if (tx.kind === "trade") trade(w, tx);
      else if (tx.kind === "burn") {
        const p = w.pools.get(tx.mint);
        if (!p || tokensOf(p, tx.owner) < tx.amount) throw failure("poor", "This wallet does not hold enough for this.");
        move(w, tx.owner, -FEE); p.tokens.set(tx.owner, tokensOf(p, tx.owner) - tx.amount); p.supply -= tx.amount;
      }
      else if (tx.kind === "sweep") {
        const box = w.boxes.get(tx.wallet) || 0n;
        w.boxes.set(tx.wallet, 0n); move(w, tx.wallet, box - FEE - tx.lamports);
      }
      else if (tx.kind === "platform-claim") { move(w, tx.treasury, w.platformBox - FEE); w.platformBox = 0n; }
      else throw failure("bad-transaction", "This is not a transaction of this stand-in.");
    } finally { world = keep; }
  }
  function trade(w, tx) {
    const q = priced(tx.mint, tx.side, tx.amount), p = w.pools.get(tx.mint);
    if (tx.side === "buy") {
      move(w, tx.owner, -(BigInt(q.pay) + FEE));
      p.realA += BigInt(q.receive); p.realB += q.net; p.tokens.set(tx.owner, tokensOf(p, tx.owner) + BigInt(q.receive));
      if (p.realB >= START.target) p.stage = "pool";
    } else {
      if (tokensOf(p, tx.owner) < BigInt(q.pay)) throw failure("poor", "This wallet does not hold enough for this.");
      p.tokens.set(tx.owner, tokensOf(p, tx.owner) - BigInt(q.pay)); p.realA -= BigInt(q.pay); p.realB -= q.gross; move(w, tx.owner, BigInt(q.receive) - FEE);
    }
    w.boxes.set(p.creator, (w.boxes.get(p.creator) || 0n) + BigInt(q.toCreatorWallet));
    w.platformBox += (BigInt(tx.side === "buy" ? q.pay : q.gross) * 2500n) / 1_000_000n;
  }
  const packed = (tx) => ({ tx, lastValid: clock + 150 });
  const text = (tx) => JSON.stringify(tx, (_k, v) => (typeof v === "bigint" ? v.toString() + "n" : v));
  const parse = (s) => JSON.parse(s, (_k, v) => (typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v));

  return {
    fake: true, isAddress, tokenAccountRent: 2_039_280n, platformOf,
    async platform(id) { return world.platforms.get(id) || null; },
    async buildPlatform({ admin, name, web }) { return { ...packed({ kind: "platform", admin, platformId: platformOf(admin), name, web }), platformId: platformOf(admin) }; },
    async platformWaiting() { return world.platformBox; },
    async buildPlatformClaim({ treasury }) { return packed({ kind: "platform-claim", treasury }); },
    async coins(mints) { const out = {}; for (const m of mints) if (world.pools.has(m)) out[m] = shape(m, world.pools.get(m)); return out; },
    async coin(mint) { return world.pools.has(mint) ? shape(mint, world.pools.get(mint)) : null; },
    forget() {},
    async quote({ mint, side, amount }) { const { net, gross, ...q } = priced(mint, side, amount); return q; },
    async buildLaunch({ payer, mint, coinWallet, platformId, name, symbol, uri, firstBuy = 0n, reserve = 0n }) { return packed({ kind: "launch", payer, mint, coinWallet, platformId, name, symbol, uri, firstBuy, reserve }); },
    async buildTrade({ owner, mint, side, amount }) { const { net, gross, ...q } = priced(mint, side, amount); return { tx: { kind: "trade", owner, mint, side, amount: BigInt(String(amount)) }, quote: q }; },
    async buildBurn({ owner, mint, amount, words }) { return packed({ kind: "burn", owner, mint, amount: BigInt(String(amount)), words }); },
    async readBurn(signature) { return world.burns.get(signature) || null; },
    async buildSweep({ wallet, coin, to, words, floor = 0n, least = 1n }) {
      const lamports = lamportsOf(world, wallet) + (world.boxes.get(wallet) || 0n) - FEE - floor;
      return lamports < least ? null : { ...packed({ kind: "sweep", wallet, mint: coin.mint, lamports, to, words }), lamports };
    },
    sign(tx, seeds) { tx.signed = [...(tx.signed || []), ...seeds.map(fakeAddressOf)]; return tx; },
    encode: (tx) => Buffer.from(text(tx)).toString("base64"),
    decode(b64) { try { const tx = parse(Buffer.from(String(b64), "base64").toString("utf8")); if (!tx || !tx.kind) throw 0; return tx; } catch { throw failure("bad-transaction", "This is not a Solana transaction."); } },
    async rehearse(tx, watch) {
      const copy = structuredClone(world), before = lamportsOf(world, watch);
      try { run(copy, tx); } catch (e) { return { ok: false, why: e.message, units: 0, balance: before, cost: null, logs: [] }; }
      return { ok: true, why: "", units: 100_000, balance: before, cost: before - lamportsOf(copy, watch), logs: [] };
    },
    async send(tx) {
      try { run(world, tx); } catch (e) { throw failure("refused", "Solana refused the transaction: " + e.message); }
      const signature = base58.encode(Uint8Array.from([...sha256(te.encode(text(tx) + ":" + ++serial)), ...sha256(te.encode("b" + serial))]));
      world.sent.set(signature, tx);
      if (tx.kind === "burn") world.burns.set(signature, { slot: clock, time: Math.floor(Date.now() / 1000), burns: [{ mint: tx.mint, owner: tx.owner, amount: tx.amount.toString() }], memos: [tx.words] });
      if (tx.kind === "sweep") onVault(tx.words, tx.lamports, signature);
      return signature;
    },
    async status(signature) { return world.sent.has(signature) ? { seen: true, failed: false, final: true, confirmed: true } : { seen: false }; },
    async balance(address) { return lamportsOf(world, address); },
    async height() { return ++clock; },
    async holding(owner, mint) { const p = world.pools.get(mint); return { lamports: lamportsOf(world, owner), units: p ? tokensOf(p, owner) : 0n }; },
    networkFee: () => FEE,
    // For the tests and the local server only.
    fund(address, lamports) { world.wallets.set(address, lamportsOf(world, address) + BigInt(lamports)); },
    graduate(mint) { world.pools.get(mint).stage = "pool"; },
  };
}
