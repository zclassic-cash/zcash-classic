// The launchpad's engine. A coin launched here is a Raydium LaunchLab coin whose creator fees do not go to a person:
// they go into the layer, to an address of the layer that belongs to that coin (its vault).
//
//   launch   the launcher signs one Solana transaction; the pool's creator is a wallet made for that coin alone
//   sweep    the engine claims that wallet's creator fees and sends them to the layer's vault, crediting the coin's vault
//   share    a fifth of what the vault receives is paid, inside the layer, to a one-time address of the launcher's private address
//   burn     a holder burns coins on Solana; the vault pays, inside the layer, vault * burned / circulating to the address the burn names
//
// Custody: every coin wallet and every coin vault is derived from the operator's secret. The operator holds them all.
import { sha256 } from "@noble/hashes/sha2";
import { base58 } from "@scure/base";
import * as L from "../core/layer.mjs";
import * as Z from "../core/stealth.mjs";
import { Conflict } from "./layer.mjs";

const te = new TextEncoder();
export const BURN_PREFIX = "zcr:1:"; // memo of a burn: which coin's vault pays, and which one-time address receives
export const RULES = {
  creatorShareBps: 2000, // of what a coin's vault receives, the part paid to the launcher
  reserve: 6_000_000n, // lamports the launcher sends to the coin's wallet: the network fees of its sweeps
  keep: 3_000_000n, // what a coin's wallet never sends on
  minSweep: 10_000_000n, // fees wait until there is 0.01 SOL to move
  minShare: 50_000n, // the launcher's share waits until it is worth an entry
  maxFirstBuy: 20_000_000_000n,
  minTreasury: 10_000_000n, // what the treasury needs to create the platform
  platformClaim: 20_000_000n,
  maxImageBytes: 220_000,
  draftLife: 2 * 3600_000,
};

export class PadRefusal extends Error { constructor(code, message, status = 400, extra = {}) { super(message); this.code = code; this.status = status; this.extra = extra; } }
const refuse = (code, message, status, extra) => { throw new PadRefusal(code, message, status, extra); };

/* ── memos and keys ───────────────────────────────────────────────────── */

export function burnWords(coin, to, hint = "") {
  if (!/^[0-9a-f]{12}$/.test(coin)) refuse("bad-coin", "A coin is named by its 12-character id.");
  return BURN_PREFIX + coin + ":" + L.enterMemo(to, hint).slice(L.ENTER_PREFIX.length);
}
export function readBurnWords(words) {
  const m = /zcr:1:([0-9a-f]{12}):([1-9A-HJ-NP-Za-km-z]{32,44}(?::[A-Za-z0-9_-]{20,230})?)/.exec(typeof words === "string" ? words : "");
  if (!m) return null;
  const inner = L.readEnterMemo(L.ENTER_PREFIX + m[2]);
  return inner ? { coin: m[1], to: inner.to, hint: inner.hint } : null;
}
// Every key of the launchpad comes from the operator's secret and a label. Nothing else is stored.
export function padSeeds(secret) {
  const raw = typeof secret === "string" ? Uint8Array.from(Buffer.from(secret.trim(), "hex")) : secret;
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new Error("The operator secret must be 32 bytes (64 hex characters).");
  return (label) => sha256(Z.concat(te.encode("zcash-classic/operator/launchpad/" + label + "/v1\0"), raw));
}
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const cut = (value, max) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const link = (value) => { const s = cut(value, 120); return /^https:\/\/[^\s"'<>]{3,}$/.test(s) ? s : ""; };

export function createPad({ store, chain, layer, seeds, site, now = () => Date.now(), random = (n) => crypto.getRandomValues(new Uint8Array(n)), suffix = "ZC", addressOf, name = "Zcash Classic", official = null }) {
  const treasurySeed = seeds("treasury"), treasury = addressOf(treasurySeed), platformId = chain.platformOf(treasury);
  const coinKeys = (id) => {
    const walletSeed = seeds("coin/" + id + "/wallet"), inner = Z.keysFromSeed(seeds("coin/" + id + "/vault"));
    return { walletSeed, wallet: addressOf(walletSeed), scalar: inner.s, vault: base58.encode(inner.S) };
  };
  // The coin's address on Solana: tried one after the other until it ends with the launchpad's two letters.
  function mintFor(id) {
    for (let n = 0; n < 60_000; n++) { const seed = seeds("coin/" + id + "/mint/" + n), address = addressOf(seed); if (address.endsWith(suffix)) return { n, seed, address }; }
    return refuse("no-address", "No address could be found for this coin. Try again.", 500);
  }

  /* ── records ────────────────────────────────────────────────────────── */

  const blank = () => ({ v: 1, platform: null, making: null, coins: [] });
  // Records read a moment ago are kept: a coin's record changes rarely, and every read of the store is counted.
  const kept = new Map();
  const KEEP_MS = 30_000;
  async function edit(doc, change, fresh) {
    for (let attempt = 0; ; attempt++) {
      const got = await store.read(doc), value = got ? got.value : fresh ? fresh() : null;
      if (!value) return null;
      const answer = await change(value);
      if (answer === false) return value;
      try { await store.write(doc, value, got ? got.tag : ""); kept.set(doc, { at: now(), value: structuredClone(value) }); return value; }
      catch (e) { if (e instanceof Conflict && attempt < 6) continue; throw e; }
    }
  }
  async function doc(name, fresh = false, life = KEEP_MS) {
    const h = kept.get(name);
    if (!fresh && h && now() - h.at < life) return structuredClone(h.value);
    const got = await store.read(name);
    if (got) { kept.set(name, { at: now(), value: structuredClone(got.value) }); if (kept.size > 600) kept.delete(kept.keys().next().value); }
    return got ? got.value : null;
  }
  const board = async (fresh = false) => (await doc("board", fresh, 8000)) || blank();
  const record = async (id, fresh = false) => (/^[0-9a-f]{12}$/.test(String(id)) ? doc("coin/" + id, fresh) : null);
  async function find(idOrMint) {
    const s = String(idOrMint || "");
    if (/^[0-9a-f]{12}$/.test(s)) return record(s);
    const row = (await board()).coins.find((c) => c.mint === s);
    return row ? record(row.id) : null;
  }
  let platformSeen = null;
  async function mode() {
    if (!layer) return "closed";
    if (platformSeen) return "open";
    const b = await board();
    if (b.platform) { platformSeen = b.platform; return "open"; }
    return "setup";
  }

  /* ── what a coin looks like from outside ────────────────────────────── */

  const accountOf = (state, address) => state.accounts.get(address) || { balance: 0n, nonce: 0 };
  // The vault's own books, from the layer's ledger and the coin's two counters. Everything it ever received is what it holds plus what it paid out.
  function books(coin, state) {
    const acct = accountOf(state, coin.vault), paidShare = BigInt(coin.sharePaid), paidBurns = BigInt(coin.burnPaid);
    const received = acct.balance + paidShare + paidBurns;
    let due = (received * BigInt(RULES.creatorShareBps)) / 10_000n - paidShare;
    if (due < 0n) due = 0n; if (due > acct.balance) due = acct.balance;
    return { acct, received, due, forHolders: acct.balance - due, paidShare, paidBurns };
  }
  function view(coin, onChain, state, full = false) {
    const b = books(coin, state), out = {
      id: coin.id, mint: coin.mint, name: coin.name, symbol: coin.symbol, ...(coin.description ? { description: coin.description } : {}),
      ...(coin.links.x ? { x: coin.links.x } : {}), ...(coin.links.web ? { web: coin.links.web } : {}), ...(coin.hasImage ? { image: site + "/api/pad/image/" + coin.id } : {}),
      launcher: coin.launcher, launchedAt: coin.liveAt, solanaWallet: coin.wallet,
      vault: { address: coin.vault, lamports: b.forHolders.toString(), received: b.received.toString(), paidToBurners: b.paidBurns.toString(), paidToLauncher: b.paidShare.toString() },
    };
    if (onChain) {
      const circulating = BigInt(onChain.circulating);
      Object.assign(out, {
        stage: onChain.stage, price: onChain.price, marketCap: onChain.marketCap, supply: onChain.supply, burned: onChain.burned, circulating: onChain.circulating, decimals: onChain.decimals,
        raised: onChain.raised, target: onChain.target, progress: Math.min(1, Number(onChain.raised) / Math.max(1, Number(onChain.target))),
        feesWaitingOnSolana: onChain.feesWaiting,
        ...(onChain.raydiumPool ? { raydiumPool: onChain.raydiumPool.id, tradeAt: "https://raydium.io/swap/?inputMint=sol&outputMint=" + coin.mint } : {}),
        // What burning one million coins would take from the vault now.
        ...(circulating > 0n ? { redeemPerMillion: ((b.forHolders * 10n ** BigInt(onChain.decimals + 6)) / circulating).toString() } : {}),
      });
    }
    if (full) {
      out.burns = coin.burns.slice(-12).reverse().map((x) => ({ signature: x.signature, burned: x.amount, state: x.state, ...(x.lamports ? { paid: x.lamports } : {}), ...(x.entry ? { entry: x.entry } : {}), at: x.at }));
      out.sweeps = coin.sweeps.slice(-8).reverse();
      out.memos = { burn: BURN_PREFIX + coin.id + ":<one-time address>:<hint>", sweep: L.ENTER_PREFIX + coin.vault };
    }
    return out;
  }

  async function status() {
    const m = await mode();
    const out = { open: m === "open", mode: m, name, treasury, platform: platformId, coinAddressesEndWith: suffix };
    if (m === "closed") return { open: false, mode: m };
    const b = await board();
    out.coins = b.coins.length;
    if (ticked) out.ticked = ticked;
    const { state } = await layer.ledger();
    let inVaults = 0n;
    for (const c of b.coins) inVaults += accountOf(state, c.vault).balance;
    out.inVaults = inVaults.toString();
    out.terms = {
      curve: "Raydium LaunchLab, constant product, priced in SOL", supply: 1_000_000_000, decimals: 6, soldOnCurve: 793_100_000, graduatesAtSol: 85,
      feePerTrade: { raydium: "0.25%", platform: "0.25%", coinVault: "1%" }, afterGraduation: { pool: "Raydium CPMM, liquidity tokens burned", poolFee: "0.25%", coinVault: "1%" },
      vaultSplit: { holders: "80%", launcher: "20%" }, launchCostLamports: { toCoinWallet: RULES.reserve.toString() },
    };
    out.custody = { kind: "custodial", what: "each coin's Solana wallet and its vault inside the layer are derived from the operator's secret", operators: 1 };
    out.memos = { burn: BURN_PREFIX + "<coin id>:<one-time address>:<hint>", sweep: L.ENTER_PREFIX + "<coin vault>" };
    return out;
  }

  let listed = { at: 0, value: null };
  async function list() {
    if (listed.value && now() - listed.at < 4000) return listed.value;
    const b = await board();
    const [onChain, { state }, docs] = await Promise.all([chain.coins(b.coins.map((c) => c.mint)).catch(() => ({})), layer.ledger(), Promise.all(b.coins.map((c) => record(c.id)))]);
    const value = docs.filter(Boolean).map((c) => view(c, onChain[c.mint], state)).reverse();
    listed = { at: now(), value };
    return value;
  }
  // The project's own token, shown first on the page. It is read on Solana like any coin; it has no vault here.
  let pinned = { at: 0, value: null };
  async function officialToken() {
    if (!official || !official.mint) return null;
    if (pinned.value && now() - pinned.at < 60_000) return pinned.value;
    const c = (await chain.coins([official.mint]).catch(() => ({})))[official.mint];
    // When Solana does not answer, the figures read last are shown again and the read is tried a little later.
    const value = c ? { mint: official.mint, symbol: official.symbol, stage: c.stage, price: c.price, marketCap: c.marketCap, supply: c.supply, decimals: c.decimals } : pinned.value || { mint: official.mint, symbol: official.symbol };
    pinned = { at: c ? now() : now() - 45_000, value };
    return value;
  }
  async function holding({ coin: which, owner }) {
    const coin = await tradable(which);
    if (!chain.isAddress(owner)) refuse("bad-owner", "The owner is a Solana wallet address.");
    const h = await chain.holding(owner, coin.mint);
    return { id: coin.id, owner, lamports: h.lamports.toString(), units: h.units.toString() };
  }
  async function detail(idOrMint) {
    const coin = await find(idOrMint);
    if (!coin) refuse("no-coin", "No coin of this launchpad has this id or address.", 404);
    if (coin.stage === "draft") {
      await settle(coin.id).catch(() => {});
      const again = await record(coin.id);
      if (again.stage === "draft") return { id: coin.id, mint: coin.mint, name: coin.name, symbol: coin.symbol, stage: "draft", ...(again.launchSignature ? { launchSignature: again.launchSignature } : {}) };
      return detail(coin.id);
    }
    const [onChain, { state }] = await Promise.all([chain.coin(coin.mint).catch(() => null), layer.ledger()]);
    return view(coin, onChain, state, true);
  }

  /* ── launch ─────────────────────────────────────────────────────────── */

  function readImage(dataUrl) {
    if (!dataUrl) return null;
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
    if (!m) refuse("bad-image", "The picture must be a PNG, JPEG or WebP.");
    const bytes = Buffer.from(m[2], "base64");
    if (bytes.length < 100 || bytes.length > RULES.maxImageBytes) refuse("bad-image", "The picture must be under " + Math.round(RULES.maxImageBytes / 1000) + " KB.");
    return { type: m[1], data: m[2] };
  }
  async function launchTransaction(coin) {
    const mint = seeds("coin/" + coin.id + "/mint/" + coin.n);
    const built = await chain.buildLaunch({ payer: coin.launcher, mint: coin.mint, coinWallet: coin.wallet, platformId: (await board()).platform.id, name: coin.name, symbol: coin.symbol, uri: site + "/api/pad/meta/" + coin.id + ".json", firstBuy: BigInt(coin.firstBuy), reserve: RULES.reserve });
    chain.sign(built.tx, [mint]);
    const tried = await chain.rehearse(built.tx, coin.launcher);
    if (!tried.ok) refuse("cannot-launch", tried.why || "Solana refused this launch in rehearsal.", 409);
    return { id: coin.id, mint: coin.mint, transaction: chain.encode(built.tx), lastValidBlockHeight: built.lastValid, costLamports: (tried.cost ?? 0n).toString(), firstBuyLamports: coin.firstBuy, signers: [coin.launcher, coin.mint] };
  }
  async function create(body) {
    if ((await mode()) !== "open") refuse("not-open", "The launchpad is being set up. Come back in a moment.", 503);
    const b = body || {};
    const coinName = cut(b.name, 32), symbol = cut(b.symbol, 10).toUpperCase();
    if (coinName.length < 2) refuse("bad-name", "Give the coin a name of 2 to 32 characters.");
    if (!/^[A-Z0-9]{2,10}$/.test(symbol)) refuse("bad-symbol", "The ticker is 2 to 10 letters or digits.");
    if (!chain.isAddress(b.launcher)) refuse("bad-launcher", "The launcher is a Solana wallet address.");
    let payout; try { Z.decodeAddress(String(b.payout)); payout = String(b.payout); } catch { refuse("bad-payout", "The launcher's share is paid to a private address (zcc1…). Open yours first."); }
    let firstBuy; try { firstBuy = BigInt(String(b.firstBuyLamports ?? "0")); } catch { firstBuy = -1n; }
    if (firstBuy < 0n || firstBuy > RULES.maxFirstBuy) refuse("bad-first-buy", "The first buy is between 0 and 20 SOL.");
    const image = readImage(b.image);
    const id = hex(random(6)), keys = coinKeys(id), mint = mintFor(id);
    const coin = {
      v: 1, id, n: mint.n, mint: mint.address, wallet: keys.wallet, vault: keys.vault, name: coinName, symbol, description: cut(b.description, 280), links: { x: link(b.x), web: link(b.web) },
      hasImage: !!image, launcher: b.launcher, payout, firstBuy: firstBuy.toString(), createdAt: now(), stage: "draft", liveAt: 0, launchSignature: "",
      swept: "0", sending: null, sweeps: [], sharePaid: "0", burnPaid: "0", plan: null, burns: [],
    };
    const answer = await launchTransaction(coin); // refused here, nothing is stored
    if (image) await store.write("image/" + id, image, "");
    await store.write("coin/" + id, coin, "");
    return answer;
  }
  async function rebuild(id) {
    const coin = await record(id);
    if (!coin) refuse("no-coin", "No such coin.", 404);
    if (coin.stage !== "draft") refuse("already-launched", "This coin is already launched.", 409);
    if (now() - coin.createdAt > RULES.draftLife) refuse("expired", "This launch was prepared too long ago. Start again.", 410);
    return launchTransaction(coin);
  }
  // A coin is launched when Solana shows its curve with the coin's own wallet as creator. Nothing else makes it so.
  async function settle(id) {
    const coin = await record(id, true);
    if (!coin || coin.stage !== "draft") return coin;
    chain.forget(coin.mint);
    const onChain = await chain.coin(coin.mint);
    if (!onChain || onChain.creator !== coin.wallet) return coin;
    const live = await edit("coin/" + id, (c) => { if (c.stage !== "draft") return false; c.stage = "live"; c.liveAt = now(); });
    await edit("board", (b) => { if (b.coins.some((c) => c.id === id)) return false; b.coins.push({ id, mint: coin.mint, vault: coin.vault, name: coin.name, symbol: coin.symbol, at: live.liveAt }); }, blank);
    listed.at = 0;
    return live;
  }
  async function launched(id, signature) {
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(String(signature))) refuse("bad-signature", "A Solana transaction signature is expected.");
    const coin = await edit("coin/" + id, (c) => { if (c.stage !== "draft" || c.launchSignature === signature) return false; c.launchSignature = signature; });
    if (!coin) refuse("no-coin", "No such coin.", 404);
    const after = await settle(id);
    return { id, mint: coin.mint, stage: after.stage === "live" ? "live" : "draft" };
  }
  async function relay(transaction) {
    const tx = chain.decode(transaction);
    return { signature: await chain.send(tx) };
  }

  /* ── trades and burns a holder signs ────────────────────────────────── */

  const tradable = async (idOrMint) => { const coin = await find(idOrMint); if (!coin || coin.stage === "draft") refuse("no-coin", "No coin of this launchpad has this id or address.", 404); return coin; };
  async function quote({ coin: which, side, amount }) {
    const coin = await tradable(which);
    try { return { id: coin.id, ...(await chain.quote({ mint: coin.mint, side, amount })) }; }
    catch (e) { if (e.code) refuse(e.code, e.message, e.code === "left-curve" ? 409 : 400, e.code === "left-curve" ? { tradeAt: "https://raydium.io/swap/?inputMint=sol&outputMint=" + coin.mint } : {}); throw e; }
  }
  async function trade({ coin: which, owner, side, amount, slippageBps }) {
    const coin = await tradable(which);
    if (!chain.isAddress(owner)) refuse("bad-owner", "The owner is a Solana wallet address.");
    const bps = Math.min(2000, Math.max(10, Number.parseInt(slippageBps ?? 300, 10) || 300));
    let built;
    try { built = await chain.buildTrade({ owner, mint: coin.mint, side, amount, slippageBps: bps }); }
    catch (e) { if (e.code) refuse(e.code, e.message, e.code === "left-curve" ? 409 : 400); throw e; }
    const tried = await chain.rehearse(built.tx, owner);
    if (!tried.ok) refuse("cannot-trade", tried.why || "Solana refused this trade in rehearsal.", 409);
    return { id: coin.id, transaction: chain.encode(built.tx), quote: built.quote, slippageBps: bps, ...(tried.cost !== null ? { costLamports: tried.cost.toString() } : {}) };
  }
  async function burnQuote({ coin: which, amount }) {
    const coin = await tradable(which);
    let units; try { units = BigInt(String(amount)); } catch { units = 0n; }
    if (units <= 0n) refuse("bad-amount", "The amount must be above zero.");
    chain.forget(coin.mint);
    const [onChain, { state }] = await Promise.all([chain.coin(coin.mint), layer.ledger()]);
    if (!onChain) refuse("solana-away", "The coin could not be read on Solana.", 502);
    const circulating = BigInt(onChain.circulating), b = books(coin, state);
    if (units > circulating) refuse("bad-amount", "That is more than what circulates.");
    return { id: coin.id, burn: units.toString(), circulating: circulating.toString(), vaultLamports: b.forHolders.toString(), receiveLamports: ((b.forHolders * units) / circulating).toString() };
  }
  async function burn({ coin: which, owner, amount, to, hint }) {
    const q = await burnQuote({ coin: which, amount }), coin = await record(q.id);
    if (!chain.isAddress(owner)) refuse("bad-owner", "The owner is a Solana wallet address.");
    if (BigInt(q.receiveLamports) <= 0n) refuse("empty-vault", "The vault would pay nothing for this burn. Nothing was prepared.", 409);
    let words; try { words = burnWords(coin.id, String(to), String(hint || "")); } catch (e) { refuse("bad-destination", "The destination is a one-time address of the layer, with its hint."); }
    const built = await chain.buildBurn({ owner, mint: coin.mint, amount: q.burn, words });
    const tried = await chain.rehearse(built.tx, owner);
    if (!tried.ok) refuse("cannot-burn", tried.why || "Solana refused this burn in rehearsal.", 409);
    return { id: coin.id, transaction: chain.encode(built.tx), memo: words, ...q };
  }
  // A burn counts once Solana made it final. Its memo names the coin and the address to pay; the burn itself says how much.
  async function burned({ coin: which, signature }) {
    const coin = await record((await tradable(which)).id, true); // read afresh: the answer says whether the vault has paid
    if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(String(signature))) refuse("bad-signature", "A Solana transaction signature is expected.");
    const known = coin.burns.find((x) => x.signature === signature);
    if (known) return { id: coin.id, signature, state: known.state, ...(known.lamports ? { paid: known.lamports } : {}) };
    let seen; try { seen = await chain.readBurn(signature); } catch (e) { if (e.code) refuse(e.code, e.message, 502); throw e; }
    if (!seen) return { id: coin.id, signature, state: "not-final" };
    if (seen.failed) refuse("failed-burn", "This transaction failed on Solana: nothing was burned.", 409);
    const words = seen.memos.map(readBurnWords).find((w) => w && w.coin === coin.id);
    const mine = seen.burns.filter((x) => x.mint === coin.mint);
    if (!words || !mine.length) refuse("not-a-burn", "This transaction is not a burn of this coin with the launchpad's memo.");
    const amount = mine.reduce((sum, x) => sum + BigInt(x.amount), 0n);
    await edit("coin/" + coin.id, (c) => { if (c.burns.some((x) => x.signature === signature)) return false; c.burns.push({ signature, owner: mine[0].owner, amount: amount.toString(), to: words.to, hint: words.hint, at: now(), state: "waiting" }); if (c.burns.length > 400) c.burns.splice(0, c.burns.length - 400); });
    return { id: coin.id, signature, state: "waiting", burned: amount.toString() };
  }

  /* ── the engine's own work ──────────────────────────────────────────── */

  // One payment out of a coin's vault, inside the layer. The plan is written down before the entry is sent, with the counter it uses:
  // if the engine stops in between, the next pass sees whether that counter was consumed and never pays twice.
  async function payFromVault(coin, keys, plan) {
    await edit("coin/" + coin.id, (c) => { c.plan = plan; });
    const entry = L.signPay({ scalar: keys.scalar, to: plan.to, lamports: plan.lamports, nonce: plan.nonce, hint: plan.hint, chain: layer.chain });
    const done = await layer.submit(entry);
    await edit("coin/" + coin.id, (c) => applyPlan(c, plan, done.id));
    return done.id;
  }
  function applyPlan(c, plan, entry) {
    // A vault's counter only goes up: a plan whose counter was already settled is never counted twice.
    if (c.settled !== undefined && plan.nonce <= c.settled) { c.plan = null; return; }
    c.settled = plan.nonce;
    if (plan.kind === "share") c.sharePaid = (BigInt(c.sharePaid) + BigInt(plan.lamports)).toString();
    else {
      c.burnPaid = (BigInt(c.burnPaid) + BigInt(plan.lamports)).toString();
      const x = c.burns.find((y) => y.signature === plan.burn);
      if (x) Object.assign(x, { state: "paid", lamports: plan.lamports, paidAt: now(), ...(entry ? { entry } : {}) });
    }
    c.plan = null;
  }
  async function work(id, book) {
    let coin = await record(id, true);
    if (!coin || coin.stage !== "live") return "skipped";
    const keys = coinKeys(id), did = [];
    // 1. A sweep sent earlier: did Solana take it?
    if (coin.sending) {
      const s = await chain.status(coin.sending.signature);
      if (s.seen && s.confirmed) coin = await edit("coin/" + id, (c) => { if (!c.sending) return false; c.sweeps.push({ signature: c.sending.signature, lamports: c.sending.lamports, at: now() }); if (c.sweeps.length > 40) c.sweeps.shift(); c.swept = (BigInt(c.swept) + BigInt(c.sending.lamports)).toString(); c.sending = null; });
      else if ((s.seen && s.failed) || (!s.seen && (await chain.height()) > coin.sending.lastValid)) coin = await edit("coin/" + id, (c) => { c.sending = null; });
    }
    // 2. Creator fees waiting on Solana go into the layer, to this coin's vault.
    chain.forget(coin.mint);
    const onChain = await chain.coin(coin.mint);
    if (onChain && !coin.sending) {
      // After graduation the pool names its own creator: the sweep only runs if that is this coin's wallet.
      const waiting = BigInt(onChain.feesWaiting), mine = !onChain.raydiumPool || onChain.raydiumPool.creator === coin.wallet;
      if (waiting >= RULES.minSweep && mine) {
        const built = await chain.buildSweep({ wallet: coin.wallet, coin: onChain, to: layer.vault, words: L.enterMemo(coin.vault), floor: RULES.keep, least: RULES.minSweep / 2n });
        if (built) {
          chain.sign(built.tx, [keys.walletSeed]);
          const tried = await chain.rehearse(built.tx, coin.wallet);
          if (tried.ok) {
            const signature = await chain.send(built.tx);
            coin = await edit("coin/" + id, (c) => { c.sending = { signature, lamports: built.lamports.toString(), lastValid: built.lastValid }; });
            did.push("sweep");
          }
        }
      }
    }
    // 3. A payment that was planned and maybe sent: settle it before planning another.
    let state = book.state;
    const again = async () => { book.state = (await layer.ledger()).state; state = book.state; };
    if (coin.plan) {
      const consumed = accountOf(state, coin.vault).nonce > coin.plan.nonce;
      coin = await edit("coin/" + id, (c) => { if (!c.plan) return false; if (consumed) applyPlan(c, c.plan, ""); else c.plan = null; });
    }
    // 4. The launcher's share of what the vault received.
    let b = books(coin, state);
    if (b.due >= RULES.minShare) {
      const pay = await Z.preparePayment(coin.payout, "Launcher share · $" + coin.symbol);
      await payFromVault(coin, keys, { kind: "share", to: pay.oneTimeAddress, hint: pay.memo, lamports: b.due.toString(), nonce: b.acct.nonce });
      did.push("share");
      coin = await record(id); await again();
    }
    // 5. Burns, oldest first: vault * burned / what circulated just before that burn.
    const waitingBurns = coin.burns.filter((x) => x.state === "waiting");
    if (waitingBurns.length && onChain) {
      let ahead = waitingBurns.reduce((sum, x) => sum + BigInt(x.amount), 0n);
      const circulatingNow = BigInt(onChain.circulating);
      for (const x of waitingBurns) {
        b = books(coin, state);
        const before = circulatingNow + ahead, amount = BigInt(x.amount), lamports = before > 0n ? (b.forHolders * amount) / before : 0n;
        ahead -= amount;
        if (lamports <= 0n) { coin = await edit("coin/" + id, (c) => { const y = c.burns.find((z) => z.signature === x.signature); if (y) { y.state = "empty"; y.paidAt = now(); } }); continue; }
        await payFromVault(coin, keys, { kind: "burn", burn: x.signature, to: x.to, hint: x.hint, lamports: lamports.toString(), nonce: b.acct.nonce });
        did.push("burn");
        coin = await record(id); await again();
      }
    }
    return did.join("+") || "nothing";
  }

  // The platform on LaunchLab: created once by the treasury, as soon as it holds enough.
  async function ensurePlatform() {
    const b = await board(true);
    if (b.platform) return "ready";
    const found = await chain.platform(platformId, true);
    if (found) { await edit("board", (x) => { x.platform = { id: platformId, at: now() }; x.making = null; }, blank); platformSeen = { id: platformId }; return "ready"; }
    if (b.making) {
      const s = await chain.status(b.making.signature);
      if (!s.seen && (await chain.height()) <= b.making.lastValid) return "creating";
      if (s.seen && !s.failed) return "creating";
      await edit("board", (x) => { x.making = null; }, blank);
    }
    if ((await chain.balance(treasury)) < RULES.minTreasury) return "waiting-for-sol";
    const built = await chain.buildPlatform({ admin: treasury, name, web: site, img: site + "/assets/icon-512.png" });
    chain.sign(built.tx, [treasurySeed]);
    const tried = await chain.rehearse(built.tx, treasury);
    if (!tried.ok) return "refused: " + tried.why;
    const signature = await chain.send(built.tx);
    await edit("board", (x) => { x.making = { signature, lastValid: built.lastValid }; }, blank);
    return "creating";
  }
  // One pass of the engine. Nothing is written when there is nothing to do.
  let running = false, turn = 0, passes = 0, ticked = 0;
  async function tick({ budgetMs = 38_000, most = 6 } = {}) {
    if (!layer) return { mode: "closed" };
    if (running) return { busy: true };
    running = true;
    const started = now(), report = { platform: "", coins: {} };
    try {
      report.platform = await ensurePlatform().catch((e) => "error: " + (e.message || e));
      const b = await board(true);
      if (b.platform && b.coins.length) {
        const count = Math.min(most, b.coins.length), book = { state: (await layer.ledger()).state };
        for (let k = 0; k < count && now() - started < budgetMs; k++) {
          const c = b.coins[(turn + k) % b.coins.length];
          report.coins[c.id] = await work(c.id, book).catch((e) => "error: " + String(e.message || e).slice(0, 140));
        }
        turn = (turn + count) % b.coins.length;
      }
      // The platform's own share is looked at once in a while, not at every pass.
      if (b.platform && chain.platformWaiting && passes++ % 15 === 0 && now() - started < budgetMs) {
        try {
          if ((await chain.platformWaiting(platformId)) >= RULES.platformClaim) {
            const built = await chain.buildPlatformClaim({ treasury, platformId });
            chain.sign(built.tx, [treasurySeed]);
            if ((await chain.rehearse(built.tx, treasury)).ok) { await chain.send(built.tx); report.platformClaim = "sent"; }
          }
        } catch (e) { report.platformClaim = "error: " + String(e.message || e).slice(0, 100); }
      }
    } finally { running = false; ticked = now(); listed.at = 0; }
    return report;
  }

  async function meta(id) {
    const coin = await record(id);
    if (!coin) return null;
    return { name: coin.name, symbol: coin.symbol, description: coin.description || coin.name + " on the " + name + " launchpad.", image: coin.hasImage ? site + "/api/pad/image/" + coin.id : site + "/assets/icon-512.png", external_url: site + "/launchpad#/c/" + coin.id,
      ...(coin.links.x || coin.links.web ? { extensions: { ...(coin.links.x ? { twitter: coin.links.x } : {}), ...(coin.links.web ? { website: coin.links.web } : {}) } } : {}),
      attributes: [{ trait_type: "Launchpad", value: name }, { trait_type: "Vault in the layer", value: coin.vault }] };
  }
  async function image(id) { const got = /^[0-9a-f]{12}$/.test(String(id)) ? await store.read("image/" + id) : null; return got ? got.value : null; }

  return { status, list, detail, officialToken, holding, create, rebuild, launched, relay, quote, trade, burnQuote, burn, burned, tick, meta, image, treasury, platformId, mode, official };
}
