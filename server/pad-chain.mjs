// The launchpad's view of Solana: what it reads from Raydium LaunchLab, and every transaction it builds.
//
// A coin launched here is an ordinary LaunchLab coin on the SOL curve. Three things are particular to it:
//   - the pool's creator is a wallet made for that coin alone, so its creator fees can only go where this file sends them;
//   - those fees leave that wallet in one transaction: claimed, unwrapped, and sent into the layer's vault with the memo
//     that credits the coin's own address inside the layer;
//   - a holder's burn carries a memo naming the one-time address that receives its share inside the layer.
// Nothing here keeps a key: the caller hands in the 32-byte seed of whatever must sign.
import { Connection, PublicKey, Keypair, SystemProgram, ComputeBudgetProgram, TransactionMessage, VersionedTransaction, TransactionInstruction } from "@solana/web3.js";
import {
  Raydium, Curve, TxVersion, LAUNCHPAD_PROGRAM, CREATE_CPMM_POOL_PROGRAM, LaunchpadPool, LaunchpadConfig, PlatformConfig, CpmmPoolInfoLayout, CpmmCreatorFeeOn,
  getPdaLaunchpadPoolId, getPdaLaunchpadVaultId, getPdaLaunchpadAuth, getPdaPlatformId, getPdaPlatformVault, getPdaPlatformFeeVaultAuth, getPdaCreatorVault,
  getPdaCreatorFeeVaultAuth, getCpmmPdaPoolId, getPdaPoolAuthority, buyExactInInstruction, claimCreatorFee, claimPlatformFeeFromVault, makeCollectCreatorFeeInstruction,
} from "@raydium-io/raydium-sdk-v2";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createSyncNativeInstruction,
  createBurnCheckedInstruction, createCloseAccountInstruction,
} from "@solana/spl-token";
import BN from "bn.js";
import { base58 } from "@scure/base";

export const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
export const CURVE_CONFIG = "6s1xP3hpbAfFoNtUNF8mfHsjr2Bd97JxFJRWLbL6aHuX"; // LaunchLab's constant-product curve priced in SOL
export const POOL_CONFIG = "CRRS5ieQmBrZjWhcj99JuGrT5tyuWDaGAXLXLFjbAtjQ"; // the Raydium pool a coin moves to: 0.25% trade fee, 1% to the creator
export const STAND_IN_PLATFORM = "4Bu96XjU84XjPDSpveTVf6LYGCkfW5FK7SNkREWcEfV4"; // Raydium's own platform: used only to rehearse before ours exists
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
// What every coin launched here starts with. Rates are in millionths of a trade.
export const TERMS = { decimals: 6, supply: 1_000_000_000, onCurve: 793_100_000, raiseSol: 85, creatorRate: 10_000, platformRate: 2_500 };
export const TOKEN_ACCOUNT_RENT = 2_039_280n;
const SOL = 1_000_000_000;
const NATIVE = new PublicKey(WRAPPED_SOL), MEMO = new PublicKey(MEMO_PROGRAM);
const STAGES = ["curve", "moving", "pool"];

export class PadError extends Error { constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); } }
const no = (code, message, extra) => { throw new PadError(code, message, extra); };
export const isSolanaAddress = (s) => { try { return typeof s === "string" && s.length >= 32 && s.length <= 44 && new PublicKey(s).toBase58() === s; } catch { return false; } };
const key = (s) => new PublicKey(s);
const big = (v) => BigInt(v.toString());
const le64 = (buf, at) => (buf && buf.length >= at + 8 ? buf.readBigUInt64LE(at) : 0n);
const text = (bytes) => Buffer.from(bytes).toString("utf8").replace(/\0+$/, "");
export const keypairOf = (seed) => Keypair.fromSeed(Uint8Array.from(seed));
export const addressOf = (seed) => keypairOf(seed).publicKey.toBase58();

// Public nodes turn a busy caller away: every request goes to the next node that takes it.
function rotating(urls, fetchImpl) {
  let at = 0;
  return async (_url, init) => {
    let last;
    for (let turn = 0; turn < urls.length * 7; turn++) {
      const i = (at + turn) % urls.length;
      try {
        const r = await fetchImpl(urls[i], { ...init, signal: AbortSignal.timeout(12_000) });
        if (r.status < 500 && r.status !== 429 && r.status !== 403) { at = i; return r; }
        last = r;
      } catch (e) { last = e; }
      if ((turn + 1) % urls.length === 0) await new Promise((go) => setTimeout(go, 500 * ((turn + 1) / urls.length)));
    }
    if (last instanceof Response) return last;
    throw last;
  };
}

export function padChain({ urls, fetchImpl = fetch, priority = 60_000 } = {}) {
  const nodes = (urls || []).filter(Boolean);
  const conn = new Connection(nodes[0], { commitment: "confirmed", fetch: rotating(nodes, fetchImpl), disableRetryOnRateLimit: true });
  const curveAuth = getPdaLaunchpadAuth(LAUNCHPAD_PROGRAM).publicKey;
  const poolOf = (mint) => getPdaLaunchpadPoolId(LAUNCHPAD_PROGRAM, key(mint), NATIVE).publicKey;
  const feeBoxOf = (creator) => getPdaCreatorVault(LAUNCHPAD_PROGRAM, key(creator), NATIVE).publicKey;
  const platformOf = (admin) => getPdaPlatformId(LAUNCHPAD_PROGRAM, key(admin)).publicKey.toBase58();
  const tokenBox = (mint, owner, program = TOKEN_PROGRAM_ID) => getAssociatedTokenAddressSync(key(mint), key(owner), true, program);
  const memo = (words, signer) => new TransactionInstruction({ programId: MEMO, keys: signer ? [{ pubkey: key(signer), isSigner: true, isWritable: false }] : [], data: Buffer.from(words, "utf8") });
  const budget = (units) => [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priority })];
  const networkFee = (units, signatures = 1) => BigInt(5000 * signatures) + (BigInt(priority) * BigInt(units)) / 1_000_000n;

  const held = new Map();
  async function remember(name, ms, read) {
    const h = held.get(name);
    if (h && Date.now() - h.at < ms) return h.value;
    const value = await read();
    held.set(name, { at: Date.now(), value });
    if (held.size > 800) held.delete(held.keys().next().value);
    return value;
  }
  const raydium = (owner) => Raydium.load({ connection: conn, owner: key(owner), cluster: "mainnet", disableLoadToken: true, disableFeatureCheck: true });
  async function wrap(payer, instructions, tables = []) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: key(payer), recentBlockhash: blockhash, instructions }).compileToV0Message(tables));
    return { tx, lastValid: lastValidBlockHeight };
  }

  /* ── the platform ─────────────────────────────────────────────────── */

  const curveRules = () => remember("curve-config", 900_000, async () => {
    const a = await conn.getAccountInfo(key(CURVE_CONFIG));
    if (!a) no("solana-away", "The curve's settings could not be read on Solana.");
    return LaunchpadConfig.decode(a.data);
  });
  // The platform account as it stands on Solana, or null while it does not exist.
  async function platform(id, fresh = false) {
    if (fresh) held.delete("platform" + id);
    return remember("platform" + id, 300_000, async () => {
      const a = await conn.getAccountInfo(key(id));
      if (!a) { held.delete("platform" + id); return null; }
      const p = PlatformConfig.decode(a.data);
      return { id, name: text(p.name), web: text(p.web), platformRate: Number(p.feeRate), creatorRate: Number(p.creatorFeeRate), poolConfig: p.cpConfigId.toBase58(), claimWallet: p.platformClaimFeeWallet.toBase58(), liquidityBurned: Number(p.burnScale) / 1e6 };
    });
  }
  // Creates the launchpad's platform on LaunchLab: 1% of each trade to the coin's creator wallet, 0.25% to the platform,
  // and at graduation every LP token of the new Raydium pool is burned.
  async function buildPlatform({ admin, name, web, img }) {
    const ray = await raydium(admin);
    const made = await ray.launchpad.createPlatformConfig({
      platformAdmin: key(admin), platformClaimFeeWallet: key(admin), platformLockNftWallet: key(admin), platformVestingWallet: key(admin), transferFeeExtensionAuth: key(admin),
      cpConfigId: key(POOL_CONFIG), migrateCpLockNftScale: { platformScale: new BN(0), creatorScale: new BN(0), burnScale: new BN(1_000_000) },
      feeRate: new BN(TERMS.platformRate), creatorFeeRate: new BN(TERMS.creatorRate), name, web, img,
      txVersion: TxVersion.V0, computeBudgetConfig: { units: 120_000, microLamports: priority },
    });
    return { tx: made.transaction, lastValid: (await conn.getLatestBlockhash("confirmed")).lastValidBlockHeight, platformId: made.extInfo.platformId.toBase58() };
  }

  /* ── reading coins ────────────────────────────────────────────────── */

  // Every coin asked for, as Solana has it now. Two reads for the curve, two more for coins that already moved to a pool.
  async function coins(mints) {
    const list = [...new Set(mints)].filter(isSolanaAddress), out = {};
    for (let from = 0; from < list.length; from += 30) {
      const part = list.slice(from, from + 30);
      const first = await conn.getMultipleAccountsInfo([...part.map(poolOf), ...part.map(key)]);
      const found = [];
      part.forEach((mint, i) => {
        const a = first[i];
        if (!a || !a.owner.equals(LAUNCHPAD_PROGRAM)) return;
        try { const raw = LaunchpadPool.decode(a.data); if (raw.mintB.equals(NATIVE)) found.push({ mint, raw, mintData: first[part.length + i] && first[part.length + i].data }); } catch { /* not a pool this code reads */ }
      });
      if (!found.length) continue;
      // Where a coin goes when it leaves the curve is fixed by its platform: one Raydium pool per pair and per fee setting.
      const settings = new Map();
      for (const id of new Set(found.map((f) => f.raw.platformId.toBase58()))) { const p = await platform(id).catch(() => null); settings.set(id, p ? p.poolConfig : POOL_CONFIG); }
      const moved = (f) => getCpmmPdaPoolId(CREATE_CPMM_POOL_PROGRAM, key(settings.get(f.raw.platformId.toBase58())), ...(Buffer.compare(key(f.mint).toBuffer(), NATIVE.toBuffer()) < 0 ? [key(f.mint), NATIVE] : [NATIVE, key(f.mint)])).publicKey;
      const second = await conn.getMultipleAccountsInfo([...found.map((f) => f.raw.vaultA), ...found.map((f) => feeBoxOf(f.raw.creator)), ...found.map(moved)]);
      const pools = [];
      found.forEach((f, i) => {
        const data = second[2 * found.length + i];
        if (f.raw.status < 2 || !data || !data.owner.equals(CREATE_CPMM_POOL_PROGRAM)) return;
        try { pools.push({ i, id: moved(f), raw: CpmmPoolInfoLayout.decode(data.data) }); } catch { /* unreadable pool */ }
      });
      const third = pools.length ? await conn.getMultipleAccountsInfo(pools.flatMap((p) => [p.raw.vaultA, p.raw.vaultB])) : [];
      found.forEach((f, i) => {
        const raw = f.raw, minted = big(raw.supply), now = f.mintData && f.mintData.length >= 44 ? le64(f.mintData, 36) : minted;
        const onCurve = le64(second[i] && second[i].data, 64), box = second[found.length + i];
        const coin = {
          mint: f.mint, curvePool: poolOf(f.mint).toBase58(), stage: STAGES[raw.status] || "curve", creator: raw.creator.toBase58(), platform: raw.platformId.toBase58(), decimals: raw.mintDecimalsA,
          minted: minted.toString(), supply: now.toString(), burned: (minted > now ? minted - now : 0n).toString(), heldByCurve: onCurve.toString(), circulating: (now > onCurve ? now - onCurve : 0n).toString(),
          raised: big(raw.realB).toString(), target: big(raw.totalFundRaisingB).toString(), sold: big(raw.realA).toString(), forSale: big(raw.totalSellA).toString(),
          feesWaiting: le64(box && box.data, 64).toString(), tokenProgram: (raw.mintProgramFlag & 1 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID).toBase58(), raw,
        };
        // On the curve, the price is the ratio of what is left on each side (virtual and real together).
        const a = big(raw.virtualA) - big(raw.realA), b = big(raw.virtualB) + big(raw.realB);
        coin.price = a > 0n ? (Number(b) / Number(a)) * 10 ** raw.mintDecimalsA / SOL : 0;
        const p = pools.find((x) => x.i === i);
        if (p) {
          const k = pools.indexOf(p), solFirst = p.raw.mintA.equals(NATIVE);
          const boxA = le64(third[2 * k] && third[2 * k].data, 64), boxB = le64(third[2 * k + 1] && third[2 * k + 1].data, 64);
          const kept = (side) => big(p.raw["protocolFees" + side]) + big(p.raw["fundFees" + side]) + big(p.raw["creatorFees" + side]);
          const liveA = boxA - kept("MintA"), liveB = boxB - kept("MintB");
          const sol = solFirst ? liveA : liveB, tokens = solFirst ? liveB : liveA;
          coin.raydiumPool = { id: p.id.toBase58(), solFirst, creator: p.raw.poolCreator.toBase58(), raw: p.raw };
          coin.feesWaiting = big(solFirst ? p.raw.creatorFeesMintA : p.raw.creatorFeesMintB).toString();
          if (tokens > 0n) coin.price = (Number(sol) / Number(tokens)) * 10 ** raw.mintDecimalsA / SOL;
        }
        coin.marketCap = coin.price * Number(now) / 10 ** raw.mintDecimalsA;
        out[f.mint] = coin;
      });
    }
    return out;
  }
  const coin = (mint) => remember("coin" + mint, 2500, async () => (await coins([mint]))[mint] || null);
  const forget = (mint) => held.delete("coin" + mint);
  async function rates(raw) {
    const [rules, plat] = await Promise.all([curveRules(), platform(raw.platformId.toBase58())]);
    if (!plat) no("solana-away", "The coin's platform could not be read on Solana.");
    return { rules, protocol: Number(rules.tradeFeeRate), platform: plat.platformRate, creator: plat.creatorRate };
  }

  // What a trade on the curve gives, by the program's own formula. amount: lamports for a buy, smallest units for a sell.
  async function quote({ mint, side, amount }) {
    const c = await coin(mint);
    if (!c) no("no-coin", "This coin has no curve on Solana.");
    if (c.stage !== "curve") no("left-curve", "This coin left its curve. It trades in its Raydium pool now.");
    let value; try { value = new BN(String(amount)); } catch { value = new BN(0); }
    if (value.lten(0)) no("bad-amount", "The amount must be above zero.");
    const r = await rates(c.raw);
    const input = { poolInfo: c.raw, curveType: r.rules.curveType, protocolFeeRate: r.rules.tradeFeeRate, platformFeeRate: new BN(r.platform), creatorFeeRate: new BN(r.creator), shareFeeRate: new BN(0), slot: 0 };
    const feeRate = (r.protocol + r.platform + r.creator) / 1e6;
    if (side === "buy") {
      const q = Curve.buyExactIn({ ...input, amountB: value }), got = q.amountA.amount.sub(q.amountA.fee || new BN(0));
      return { side, mint, pay: q.amountB.toString(), receive: got.toString(), capped: q.amountB.lt(value), toCreatorWallet: q.splitFee.creatorFee.toString(), feeRate };
    }
    if (side === "sell") {
      const q = Curve.sellExactIn({ ...input, amountA: value });
      return { side, mint, pay: value.toString(), receive: q.amountB.toString(), toCreatorWallet: q.splitFee.creatorFee.toString(), feeRate };
    }
    return no("bad-side", "A trade is a buy or a sell.");
  }

  /* ── transactions a visitor signs ─────────────────────────────────── */

  // A new coin, in one transaction the launcher pays for and signs. The pool's creator is the coin's own wallet, which does not sign:
  // LaunchLab has no instruction that changes a pool's creator, so from here on only that wallet can claim this coin's creator fees.
  async function buildLaunch({ payer, mint, coinWallet, platformId, name, symbol, uri, firstBuy = 0n, reserve = 0n }) {
    const ray = await raydium(coinWallet), unit = new BN(10).pow(new BN(TERMS.decimals)), mintKey = key(mint), who = key(payer);
    const made = await ray.launchpad.createLaunchpad({
      programId: LAUNCHPAD_PROGRAM, mintA: mintKey, decimals: TERMS.decimals, name, symbol, uri, migrateType: "cpmm", creatorFeeOn: CpmmCreatorFeeOn.OnlyTokenB,
      configId: key(CURVE_CONFIG), configInfo: await curveRules(), mintBDecimals: 9, platformId: key(platformId),
      supply: new BN(TERMS.supply).mul(unit), totalSellA: new BN(TERMS.onCurve).mul(unit), totalFundRaisingB: new BN(TERMS.raiseSol).mul(new BN(SOL)),
      txVersion: TxVersion.V0, feePayer: who, buyAmount: new BN(1), createOnly: true, slippage: new BN(100), skipCheckMintB: true,
    });
    if (made.transactions.length !== 1) no("too-large", "The launch does not fit in one transaction.");
    const built = made.transactions[0].message;
    const tables = (await Promise.all(built.addressTableLookups.map((l) => remember("table" + l.accountKey.toBase58(), 3_600_000, async () => (await conn.getAddressLookupTable(l.accountKey)).value)))).filter(Boolean);
    if (tables.length !== built.addressTableLookups.length) no("solana-away", "A lookup table of the launch could not be read.");
    const create = TransactionMessage.decompile(built, { addressLookupTableAccounts: tables }).instructions.filter((i) => !i.programId.equals(ComputeBudgetProgram.programId));
    const list = [...budget(firstBuy > 0n ? 420_000 : 300_000), ...create];
    if (reserve > 0n) list.push(SystemProgram.transfer({ fromPubkey: who, toPubkey: key(coinWallet), lamports: reserve }));
    if (firstBuy > 0n) {
      // The first buy happens in the same transaction, before anyone else can trade, and its coins go to the launcher.
      const pool = poolOf(mint), bag = tokenBox(mint, payer), wsol = tokenBox(WRAPPED_SOL, payer);
      list.push(
        createAssociatedTokenAccountIdempotentInstruction(who, bag, who, mintKey),
        createAssociatedTokenAccountIdempotentInstruction(who, wsol, who, NATIVE),
        SystemProgram.transfer({ fromPubkey: who, toPubkey: wsol, lamports: firstBuy }),
        createSyncNativeInstruction(wsol),
        buyExactInInstruction(LAUNCHPAD_PROGRAM, who, curveAuth, key(CURVE_CONFIG), key(platformId), pool, bag, wsol,
          getPdaLaunchpadVaultId(LAUNCHPAD_PROGRAM, pool, mintKey).publicKey, getPdaLaunchpadVaultId(LAUNCHPAD_PROGRAM, pool, NATIVE).publicKey, mintKey, NATIVE, TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID,
          getPdaPlatformVault(LAUNCHPAD_PROGRAM, key(platformId), NATIVE).publicKey, feeBoxOf(coinWallet), new BN(firstBuy.toString()), new BN(1), new BN(0)),
        createCloseAccountInstruction(wsol, who, who),
      );
    }
    const { tx, lastValid } = await wrap(payer, list, tables);
    const signers = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map((k) => k.toBase58());
    if (signers.length !== 2 || signers[0] !== payer || signers[1] !== mint) no("bad-launch", "The launch asks for signatures it should not need.");
    return { tx, lastValid };
  }

  async function buildTrade({ owner, mint, side, amount, slippageBps = 300 }) {
    const q = await quote({ mint, side, amount }), c = await coin(mint), r = await rates(c.raw), ray = await raydium(owner);
    const common = { programId: LAUNCHPAD_PROGRAM, mintA: key(mint), txVersion: TxVersion.V0, slippage: new BN(slippageBps), poolInfo: c.raw, configInfo: r.rules, platformFeeRate: new BN(r.platform), mintAProgram: key(c.tokenProgram), skipCheckMintA: true, skipCheckMintB: true, computeBudgetConfig: { units: 400_000, microLamports: priority } };
    const made = side === "buy" ? await ray.launchpad.buyToken({ ...common, buyAmount: new BN(String(amount)) }) : await ray.launchpad.sellToken({ ...common, sellAmount: new BN(String(amount)) });
    return { tx: made.transaction, quote: q };
  }

  // A holder burns coins. The memo says which coin's vault pays, and which one-time address inside the layer receives.
  async function buildBurn({ owner, mint, amount, words }) {
    const who = key(owner), c = await coin(mint), program = key(c ? c.tokenProgram : TOKEN_PROGRAM_ID.toBase58());
    const { tx, lastValid } = await wrap(owner, [...budget(180_000), createBurnCheckedInstruction(tokenBox(mint, owner, program), key(mint), who, BigInt(amount), c ? c.decimals : TERMS.decimals, [], program), memo(words, owner)]);
    return { tx, lastValid };
  }
  // A burn as Solana recorded it, once final: who burned, how much of which coin, and the memos of that transaction.
  async function readBurn(signature) {
    let tx;
    try { tx = await conn.getParsedTransaction(signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 }); } catch { no("solana-away", "Solana did not answer. Try again in a moment."); }
    if (!tx) return null;
    if (tx.meta && tx.meta.err) return { failed: true };
    const all = [...tx.transaction.message.instructions, ...((tx.meta && tx.meta.innerInstructions) || []).flatMap((x) => x.instructions)];
    const burns = [], memos = [];
    for (const ix of all) {
      const program = ix.programId.toBase58();
      if (program === MEMO_PROGRAM && typeof ix.parsed === "string") memos.push(ix.parsed);
      if ((program === TOKEN_PROGRAM_ID.toBase58() || program === TOKEN_2022_PROGRAM_ID.toBase58()) && ix.parsed && (ix.parsed.type === "burn" || ix.parsed.type === "burnChecked")) {
        const info = ix.parsed.info;
        burns.push({ mint: info.mint, owner: info.authority || info.multisigAuthority || "", amount: String(info.amount ?? (info.tokenAmount && info.tokenAmount.amount) ?? "0") });
      }
    }
    return { slot: tx.slot, time: tx.blockTime || 0, burns, memos };
  }

  /* ── transactions the operator signs ──────────────────────────────── */

  // Moves a coin's creator fees into the layer, in one transaction signed by the coin's wallet: claim them (from the curve, or from
  // the Raydium pool once the coin moved there), unwrap them, and send them to the layer's vault with the memo that credits the coin.
  // How much the claim brings is not guessed: the claim is rehearsed first, and what the wallet would hold above `floor` is what gets sent.
  // Returns null when that is less than `least`.
  async function buildSweep({ wallet, coin: c, to, words, floor = 0n, least = 1n }) {
    const claim = await sweepOf({ wallet, coin: c });
    const tried = await conn.simulateTransaction(claim.tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses: [wallet] } });
    if (tried.value.err || !tried.value.accounts || !tried.value.accounts[0]) return null;
    // The final transaction costs the same network fee as the rehearsed one: the transfer adds no signature.
    const lamports = BigInt(tried.value.accounts[0].lamports) - floor;
    if (lamports < least) return null;
    return { ...(await sweepOf({ wallet, coin: c, lamports, to, words })), lamports };
  }
  async function sweepOf({ wallet, coin: c, lamports = 0n, to, words }) {
    const who = key(wallet), wsol = tokenBox(WRAPPED_SOL, wallet), list = [...budget(c.raydiumPool ? 160_000 : 110_000), createAssociatedTokenAccountIdempotentInstruction(who, wsol, who, NATIVE)];
    if (c.raydiumPool) {
      const program = key(c.tokenProgram), p = c.raydiumPool.raw, bag = tokenBox(c.mint, wallet, program), coinFirst = !c.raydiumPool.solFirst;
      list.push(
        createAssociatedTokenAccountIdempotentInstruction(who, bag, who, key(c.mint), program),
        makeCollectCreatorFeeInstruction(CREATE_CPMM_POOL_PROGRAM, who, getPdaPoolAuthority(CREATE_CPMM_POOL_PROGRAM).publicKey, key(c.raydiumPool.id), p.configId, p.vaultA, p.vaultB, p.mintA, p.mintB,
          coinFirst ? bag : wsol, coinFirst ? wsol : bag, p.mintProgramA, p.mintProgramB),
      );
    } else if (BigInt(c.feesWaiting) > 0n) {
      list.push(claimCreatorFee(LAUNCHPAD_PROGRAM, who, getPdaCreatorFeeVaultAuth(LAUNCHPAD_PROGRAM).publicKey, feeBoxOf(wallet), wsol, NATIVE, TOKEN_PROGRAM_ID));
    }
    list.push(createCloseAccountInstruction(wsol, who, who));
    if (lamports > 0n) list.push(SystemProgram.transfer({ fromPubkey: who, toPubkey: key(to), lamports }), memo(words));
    return wrap(wallet, list);
  }
  // The platform's own share of the trades, claimed to the treasury.
  async function buildPlatformClaim({ treasury, platformId }) {
    const who = key(treasury), wsol = tokenBox(WRAPPED_SOL, treasury);
    return wrap(treasury, [...budget(90_000), createAssociatedTokenAccountIdempotentInstruction(who, wsol, who, NATIVE),
      claimPlatformFeeFromVault(LAUNCHPAD_PROGRAM, key(platformId), who, getPdaPlatformFeeVaultAuth(LAUNCHPAD_PROGRAM).publicKey, getPdaPlatformVault(LAUNCHPAD_PROGRAM, key(platformId), NATIVE).publicKey, wsol, NATIVE, TOKEN_PROGRAM_ID),
      createCloseAccountInstruction(wsol, who, who)]);
  }
  async function platformWaiting(platformId) {
    const a = await conn.getAccountInfo(getPdaPlatformVault(LAUNCHPAD_PROGRAM, key(platformId), NATIVE).publicKey);
    return le64(a && a.data, 64);
  }

  /* ── sending and checking ─────────────────────────────────────────── */

  const sign = (tx, seeds) => { tx.sign(seeds.map(keypairOf)); return tx; };
  const encode = (tx) => Buffer.from(tx.serialize()).toString("base64");
  const decode = (b64) => { try { return VersionedTransaction.deserialize(Buffer.from(String(b64), "base64")); } catch { return no("bad-transaction", "This is not a Solana transaction."); } };
  const signatureOf = (tx) => { const s = tx.signatures[0]; return s && s.some((b) => b !== 0) ? base58.encode(s) : ""; };
  // Runs a transaction on Solana's current state without sending it. Signatures are not checked.
  async function rehearse(tx, watch) {
    const who = key(watch), before = BigInt(await conn.getBalance(who));
    const s = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses: [who.toBase58()] } });
    const after = s.value.accounts && s.value.accounts[0] ? BigInt(s.value.accounts[0].lamports) : null, logs = s.value.logs || [], all = logs.join(" ") + JSON.stringify(s.value.err || "");
    const why = !s.value.err ? ""
      : before === 0n || /AccountNotFound|InvalidAccountForFee/.test(all) ? "This wallet holds no SOL."
      : /insufficient lamports|insufficient funds|"Custom":1\b/.test(all) ? "This wallet does not hold enough for this."
      : /slippage|ExceededSlippage/i.test(all) ? "The price moved past the limit you set."
      : "Solana refused this transaction in rehearsal.";
    return { ok: !s.value.err, why, units: s.value.unitsConsumed || 0, balance: before, cost: after === null ? null : before - after, logs: logs.slice(-6) };
  }
  async function send(tx) {
    if (tx.signatures.some((s) => s.every((b) => b === 0))) no("unsigned", "The transaction is not fully signed.");
    try { return await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 }); }
    catch (e) { return no("refused", "Solana refused the transaction: " + String(e.message || e).split("\n")[0].slice(0, 180)); }
  }
  async function status(signature) {
    const r = await conn.getSignatureStatuses([signature], { searchTransactionHistory: true }), s = r.value[0];
    if (!s) return { seen: false };
    return { seen: true, failed: !!s.err, final: s.confirmationStatus === "finalized", confirmed: s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" };
  }
  const balance = async (address) => BigInt(await conn.getBalance(key(address)));
  const height = () => conn.getBlockHeight("confirmed");
  async function holding(owner, mint) {
    const [w, t, t2] = await conn.getMultipleAccountsInfo([key(owner), tokenBox(mint, owner), tokenBox(mint, owner, TOKEN_2022_PROGRAM_ID)]);
    return { lamports: BigInt(w ? w.lamports : 0), units: le64((t || t2) && (t || t2).data, 64) };
  }
  // The same for many owners at once, in one read.
  async function holdings(owners, mint) {
    const got = await conn.getMultipleAccountsInfo(owners.flatMap((o) => [key(o), tokenBox(mint, o), tokenBox(mint, o, TOKEN_2022_PROGRAM_ID)]));
    return owners.map((owner, i) => ({ owner, system: !!got[3 * i] && got[3 * i].owner.equals(SystemProgram.programId), lamports: BigInt(got[3 * i] ? got[3 * i].lamports : 0), units: le64((got[3 * i + 1] || got[3 * i + 2]) && (got[3 * i + 1] || got[3 * i + 2]).data, 64) }));
  }

  return {
    real: true, isAddress: isSolanaAddress, tokenAccountRent: TOKEN_ACCOUNT_RENT, conn, platformOf, platform, buildPlatform, platformWaiting, buildPlatformClaim, coins, coin, forget, quote, buildLaunch, buildTrade, buildBurn, readBurn, buildSweep,
    sign, encode, decode, signatureOf, rehearse, send, status, balance, height, holding, holdings, networkFee, feeBoxOf: (c) => feeBoxOf(c).toBase58(),
  };
}
