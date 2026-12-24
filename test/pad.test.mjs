import test from "node:test";
import assert from "node:assert/strict";
import * as Z from "../core/stealth.mjs";
import * as L from "../core/layer.mjs";
import { createLayer, operatorKeys, memoryStore, fakeSolana } from "../server/layer.mjs";
import { createPad, padSeeds, burnWords, readBurnWords, RULES, BURN_PREFIX } from "../server/pad.mjs";
import { createPadApi, PAD_ROUTES } from "../server/pad-api.mjs";
import { memoryDocs } from "../server/pad-store.mjs";
import { fakePadChain, fakeAddressOf } from "../server/pad-fake.mjs";

const SOL = 1_000_000_000n, SECRET = new Uint8Array(32).fill(9);
const address = (n) => fakeAddressOf(new Uint8Array(32).fill(n));

function setup() {
  let clock = 1_800_000_000_000;
  const now = () => (clock += 1000);
  const layer = createLayer({ store: memoryStore(), solana: fakeSolana(), keys: operatorKeys(SECRET), mode: "dev", now });
  const chain = fakePadChain({ onVault: (words, lamports) => { const m = L.readEnterMemo(words); layer.solana.enter(layer.vault, m.to, lamports, m.hint); } });
  const pad = createPad({ store: memoryDocs(), chain, layer, seeds: padSeeds(SECRET), site: "https://pad.test", now, addressOf: fakeAddressOf });
  // One pass of everything the clocks do: the launchpad, then the layer, then the launchpad again.
  const turn = async () => { const a = await pad.tick(); await layer.tick(); const b = await pad.tick(); await layer.tick(); return [a, b]; };
  return { layer, chain, pad, turn, now };
}
async function opened() {
  const s = setup();
  s.chain.fund(s.pad.treasury, 50_000_000n);
  await s.pad.tick(); await s.pad.tick();
  assert.equal(await s.pad.mode(), "open");
  return s;
}
async function launch(s, extra = {}) {
  const launcher = extra.launcher || address(21), keys = Z.randomKeys();
  s.chain.fund(launcher, 30n * SOL);
  const made = await s.pad.create({ name: "Classic", symbol: "zclassic", description: "A coin for the tests.", launcher, payout: keys.address, web: "https://classic.test", ...extra });
  const { signature } = await s.pad.relay(made.transaction);
  const after = await s.pad.launched(made.id, signature);
  return { ...made, launcher, keys, after };
}
async function buy(s, id, who, lamports) {
  s.chain.fund(who, lamports + SOL);
  const t = await s.pad.trade({ coin: id, owner: who, side: "buy", amount: lamports.toString() });
  await s.pad.relay(t.transaction);
  return t.quote;
}
const insideOf = async (s, a) => ((await s.layer.ledger()).state.accounts.get(a) || { balance: 0n }).balance;

test("keys: every launchpad key comes from the operator's secret, and none is the vault's or the anchor's", () => {
  const seeds = padSeeds(SECRET), ops = operatorKeys(SECRET);
  const all = [fakeAddressOf(seeds("treasury")), fakeAddressOf(seeds("coin/aaaaaaaaaaaa/wallet")), fakeAddressOf(seeds("coin/bbbbbbbbbbbb/wallet")), ops.vault.address, ops.anchor.address];
  assert.equal(new Set(all).size, all.length);
  assert.equal(fakeAddressOf(padSeeds(SECRET)("treasury")), all[0]);
  assert.notEqual(fakeAddressOf(padSeeds(new Uint8Array(32).fill(8))("treasury")), all[0]);
  assert.throws(() => padSeeds("abcd"));
});

test("burn memo: written and read back, and nothing else is taken for one", () => {
  const to = address(5), hint = "zcc:1:" + "A".repeat(60);
  const words = burnWords("0123456789ab", to, hint);
  assert.ok(words.startsWith(BURN_PREFIX + "0123456789ab:" + to));
  assert.deepEqual(readBurnWords("[1] " + words), { coin: "0123456789ab", to, hint });
  assert.deepEqual(readBurnWords(burnWords("0123456789ab", to)), { coin: "0123456789ab", to, hint: "" });
  assert.equal(readBurnWords("zcr:1:xyz:" + to), null);
  assert.equal(readBurnWords(L.enterMemo(to)), null);
  assert.throws(() => burnWords("short", to));
});

test("setup: the launchpad opens once its treasury could create the platform", async () => {
  const s = setup();
  assert.equal(await s.pad.mode(), "setup");
  assert.equal((await s.pad.tick()).platform, "waiting-for-sol");
  await assert.rejects(s.pad.create({ name: "Early", symbol: "EARLY", launcher: address(3), payout: Z.randomKeys().address }), (e) => e.code === "not-open" && e.status === 503);
  s.chain.fund(s.pad.treasury, 20_000_000n);
  assert.equal((await s.pad.tick()).platform, "creating");
  assert.equal((await s.pad.tick()).platform, "ready");
  const st = await s.pad.status();
  assert.equal(st.mode, "open"); assert.equal(st.coins, 0); assert.equal(st.platform, s.pad.platformId);
  assert.ok(!JSON.stringify(st).includes("null"));
});

test("launch: one transaction for the launcher, the coin's own wallet as creator, an address ending in ZC", async () => {
  const s = await opened(), made = await launch(s, { firstBuyLamports: (2n * SOL).toString() });
  assert.ok(made.mint.endsWith("ZC"));
  assert.deepEqual(made.signers, [made.launcher, made.mint]);
  assert.equal(made.after.stage, "live");
  const [coin] = await s.pad.list();
  assert.equal(coin.symbol, "ZCLASSIC"); assert.equal(coin.stage, "curve"); assert.equal(coin.launcher, made.launcher);
  assert.equal((await s.chain.coin(made.mint)).creator, coin.solanaWallet);
  assert.notEqual(coin.solanaWallet, made.launcher);
  assert.equal(await s.chain.balance(coin.solanaWallet), RULES.reserve);
  assert.ok((await s.chain.holding(made.launcher, made.mint)).units > 0n, "the first buy went to the launcher");
  assert.ok(!JSON.stringify(coin).includes(made.keys.address), "the launcher's private address is never shown");
  const meta = await s.pad.meta(made.id);
  assert.equal(meta.symbol, "ZCLASSIC"); assert.ok(meta.external_url.includes(made.id));
});

test("launch: what is refused, and that a refusal stores nothing", async () => {
  const s = await opened(), launcher = address(22), payout = Z.randomKeys().address;
  s.chain.fund(launcher, SOL);
  const base = { name: "Fine", symbol: "FINE", launcher, payout };
  for (const [bad, code] of [[{ name: "x" }, "bad-name"], [{ symbol: "no good" }, "bad-symbol"], [{ launcher: "nobody" }, "bad-launcher"], [{ payout: launcher }, "bad-payout"], [{ firstBuyLamports: "-1" }, "bad-first-buy"], [{ firstBuyLamports: (21n * SOL).toString() }, "bad-first-buy"], [{ image: "data:text/html;base64,AAAA" }, "bad-image"]])
    await assert.rejects(s.pad.create({ ...base, ...bad }), (e) => e.code === code, code);
  await assert.rejects(s.pad.create({ ...base, launcher: address(23) }), (e) => e.code === "cannot-launch" && e.status === 409);
  assert.equal((await s.pad.list()).length, 0);
  // A prepared launch that was never sent is not a coin.
  const made = await s.pad.create(base);
  assert.equal((await s.pad.list()).length, 0);
  assert.equal((await s.pad.detail(made.id)).stage, "draft");
  assert.ok((await s.pad.rebuild(made.id)).transaction);
  await assert.rejects(s.pad.trade({ coin: made.id, owner: launcher, side: "buy", amount: "1000000" }), (e) => e.code === "no-coin");
});

test("fees: a trade's creator fee goes into the layer, four fifths to the coin's vault and one fifth to the launcher's private address", async () => {
  const s = await opened(), made = await launch(s), buyer = address(31);
  const q = await buy(s, made.id, buyer, 5n * SOL);
  assert.equal(BigInt(q.toCreatorWallet), 50_000_000n);
  const [first] = await s.turn();
  assert.equal(first.coins[made.id], "sweep");
  let coin = await s.pad.detail(made.id);
  const received = BigInt(coin.vault.received);
  assert.ok(received >= 50_000_000n && received < 54_000_000n, "the fee, plus what the coin's wallet held above what it keeps");
  assert.equal(BigInt(coin.vault.paidToLauncher), (received * 2000n) / 10_000n);
  assert.equal(BigInt(coin.vault.lamports), received - (received * 2000n) / 10_000n);
  assert.equal(await insideOf(s, coin.vault.address), BigInt(coin.vault.lamports));
  assert.equal(coin.sweeps.length, 1);
  assert.equal(await s.chain.balance(coin.solanaWallet), RULES.keep);
  // The launcher finds the share with the private address alone.
  const { blocks } = await s.layer.blocks(1, 50);
  const found = [];
  for (const b of blocks) for (const e of b.entries) { const hit = e.hint ? await Z.readPayment(e.hint, made.keys) : null; if (hit && hit.oneTimeAddress === e.to) found.push({ ...e, note: hit.note }); }
  assert.equal(found.length, 1);
  assert.equal(found[0].lamports, coin.vault.paidToLauncher); assert.equal(found[0].from, coin.vault.address); assert.match(found[0].note, /ZCLASSIC/);
  // Nothing more happens until there is more to move.
  assert.deepEqual(Object.values((await s.pad.tick()).coins), ["nothing"]);
  assert.equal((await s.pad.status()).inVaults, coin.vault.lamports);
});

test("burn: the vault pays vault * burned / circulating, inside the layer, to the address the burn names, once", async () => {
  const s = await opened(), made = await launch(s), a = address(41), b = address(42);
  await buy(s, made.id, a, 6n * SOL); await buy(s, made.id, b, 2n * SOL);
  await s.turn();
  const before = await s.pad.detail(made.id), vault = BigInt(before.vault.lamports), circulating = BigInt(before.circulating);
  const mine = (await s.chain.holding(a, made.mint)).units, half = mine / 2n;
  const holder = Z.randomKeys(), pay = await Z.preparePayment(holder.address, "my burn");
  const quote = await s.pad.burnQuote({ coin: made.id, amount: half.toString() });
  assert.equal(BigInt(quote.receiveLamports), (vault * half) / circulating);
  const built = await s.pad.burn({ coin: made.id, owner: a, amount: half.toString(), to: pay.oneTimeAddress, hint: pay.memo });
  assert.deepEqual(readBurnWords(built.memo), { coin: made.id, to: pay.oneTimeAddress, hint: pay.memo });
  const { signature } = await s.pad.relay(built.transaction);
  assert.equal((await s.pad.burned({ coin: made.id, signature })).state, "waiting");
  assert.equal((await s.pad.burned({ coin: made.id, signature })).state, "waiting", "told twice, counted once");
  await s.pad.tick();
  const after = await s.pad.detail(made.id);
  assert.equal(after.burns[0].state, "paid"); assert.equal(after.burns[0].paid, quote.receiveLamports);
  assert.equal(await insideOf(s, pay.oneTimeAddress), BigInt(quote.receiveLamports));
  assert.equal(BigInt(after.vault.lamports), vault - BigInt(quote.receiveLamports));
  assert.equal(BigInt(after.circulating), circulating - half);
  assert.equal(BigInt(after.burned), half);
  // What is left per coin did not go down for those who stayed.
  assert.ok(BigInt(after.redeemPerMillion) >= BigInt(before.redeemPerMillion));
  await s.pad.tick(); await s.pad.tick();
  assert.equal(await insideOf(s, pay.oneTimeAddress), BigInt(quote.receiveLamports), "never paid twice");
  // The holder can read it and spend it with the private address.
  const hit = await Z.readPayment(pay.memo, holder);
  assert.equal(hit.oneTimeAddress, pay.oneTimeAddress); assert.equal(hit.note, "my burn");
});

test("burn: two burns waiting are paid in order, each on what circulated just before it", async () => {
  const s = await opened(), made = await launch(s), a = address(51), b = address(52);
  await buy(s, made.id, a, 4n * SOL); await buy(s, made.id, b, 4n * SOL);
  await s.turn();
  const start = await s.pad.detail(made.id), V = BigInt(start.vault.lamports), C = BigInt(start.circulating);
  const sigs = [];
  for (const who of [a, b]) {
    const amount = (await s.chain.holding(who, made.mint)).units / 4n, pay = await Z.preparePayment(Z.randomKeys().address);
    const built = await s.pad.burn({ coin: made.id, owner: who, amount: amount.toString(), to: pay.oneTimeAddress, hint: pay.memo });
    const { signature } = await s.pad.relay(built.transaction);
    await s.pad.burned({ coin: made.id, signature });
    sigs.push({ signature, amount, to: pay.oneTimeAddress });
  }
  await s.pad.tick();
  const first = (V * sigs[0].amount) / C, second = ((V - first) * sigs[1].amount) / (C - sigs[0].amount);
  assert.equal(await insideOf(s, sigs[0].to), first);
  assert.equal(await insideOf(s, sigs[1].to), second);
});

test("burn: what is refused", async () => {
  const s = await opened(), one = await launch(s), a = address(61);
  const pay = await Z.preparePayment(Z.randomKeys().address);
  await buy(s, one.id, a, SOL); await buy(s, one.id, address(62), SOL / 2n);
  const units = (await s.chain.holding(a, one.mint)).units;
  // The vault is still empty: nothing is prepared.
  await assert.rejects(s.pad.burn({ coin: one.id, owner: a, amount: (units / 2n).toString(), to: pay.oneTimeAddress, hint: pay.memo }), (e) => e.code === "empty-vault" && e.status === 409);
  await s.turn();
  await assert.rejects(s.pad.burnQuote({ coin: one.id, amount: "0" }), (e) => e.code === "bad-amount");
  await assert.rejects(s.pad.burnQuote({ coin: one.id, amount: (10n ** 18n).toString() }), (e) => e.code === "bad-amount");
  await assert.rejects(s.pad.burn({ coin: one.id, owner: a, amount: (units / 2n).toString(), to: "not-an-address", hint: "" }), (e) => e.code === "bad-destination");
  // A burn too small for the vault to pay a single lamport is not prepared either.
  await assert.rejects(s.pad.burn({ coin: one.id, owner: a, amount: "1", to: pay.oneTimeAddress, hint: pay.memo }), (e) => e.code === "empty-vault");
  await assert.rejects(s.pad.burn({ coin: one.id, owner: a, amount: (units + 1n).toString(), to: pay.oneTimeAddress, hint: pay.memo }), (e) => e.code === "cannot-burn");
  await assert.rejects(s.pad.burned({ coin: one.id, signature: "x" }), (e) => e.code === "bad-signature");
  assert.equal((await s.pad.burned({ coin: one.id, signature: "5".repeat(88) })).state, "not-final");
  // A burn made for another coin's vault is not counted here.
  const built = await s.chain.buildBurn({ owner: a, mint: one.mint, amount: "1000000", words: burnWords("ffffffffffff", pay.oneTimeAddress, pay.memo) });
  const stray = await s.chain.send(built.tx);
  await assert.rejects(s.pad.burned({ coin: one.id, signature: stray }), (e) => e.code === "not-a-burn");
});

test("engine: a payment sent just before a stop is not sent again", async () => {
  const s = await opened(), made = await launch(s), a = address(71);
  await buy(s, made.id, a, 5n * SOL);
  await s.pad.tick(); await s.layer.tick();
  // The layer takes the entry, then the engine stops before it could write that down.
  const real = s.layer.submit; let stopped = false;
  s.layer.submit = async (entry) => { const done = await real(entry); if (!stopped) { stopped = true; throw new Error("stopped"); } return done; };
  const report = await s.pad.tick();
  assert.match(report.coins[made.id], /^error/);
  await s.pad.tick(); await s.pad.tick();
  const coin = await s.pad.detail(made.id), received = BigInt(coin.vault.received);
  assert.equal(BigInt(coin.vault.paidToLauncher), (received * 2000n) / 10_000n);
  assert.equal(await insideOf(s, coin.vault.address), received - (received * 2000n) / 10_000n);
});

test("engine: only one pass at a time, and coins take turns", async () => {
  const s = await opened();
  const [x, y] = await Promise.all([s.pad.tick(), s.pad.tick()]);
  assert.equal([x, y].filter((r) => r.busy).length, 1);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await launch(s, { symbol: "C" + i, launcher: address(80 + i) })).id);
  const seen = new Set();
  for (let i = 0; i < 3; i++) for (const id of Object.keys((await s.pad.tick({ most: 1 })).coins)) seen.add(id);
  assert.deepEqual([...seen].sort(), [...ids].sort());
});

test("after graduation: trades are sent to Raydium, the vault and burns stay", async () => {
  const s = await opened(), made = await launch(s), a = address(91);
  await buy(s, made.id, a, 3n * SOL); await s.turn();
  s.chain.graduate(made.mint);
  await assert.rejects(s.pad.trade({ coin: made.id, owner: a, side: "buy", amount: "1000000" }), (e) => e.code === "left-curve" && e.status === 409);
  await assert.rejects(s.pad.quote({ coin: made.id, side: "buy", amount: "1000000" }), (e) => e.code === "left-curve" && e.extra.tradeAt.includes(made.mint));
  const coin = await s.pad.detail(made.mint);
  assert.equal(coin.stage, "pool"); assert.ok(coin.tradeAt.includes(made.mint));
  assert.ok(BigInt((await s.pad.burnQuote({ coin: made.id, amount: "1000000000000" })).receiveLamports) > 0n);
});

test("routes: reads, refusals, limits and the clock's secret", async () => {
  const s = await opened(), made = await launch(s);
  const api = createPadApi({ pad: s.pad, tickSecret: "clock", now: s.now });
  const call = async (method, path, extra = {}) => { const r = await api({ method, path, ip: "1.1.1.1", ...extra }); return r && { status: r.status, body: r.headers["content-type"].startsWith("application/json") ? JSON.parse(r.body) : r.body, headers: r.headers }; };
  assert.equal(await api({ method: "GET", path: "/api/health" }), null);
  const home = await call("GET", "/api/pad");
  assert.equal(home.status, 200); assert.equal(home.body.mode, "open"); assert.equal(home.body.coins, 1);
  assert.deepEqual(Object.keys(home.body.routes), Object.keys(PAD_ROUTES));
  assert.equal((await call("GET", "/api/pad/coins")).body.coins[0].id, made.id);
  assert.equal((await call("GET", "/api/pad/coin", { query: { mint: made.mint } })).body.id, made.id);
  assert.equal((await call("GET", "/api/pad/coin", { query: { id: "000000000000" } })).status, 404);
  assert.equal((await call("GET", "/api/pad/quote", { query: { id: made.id, side: "buy", amount: "100000000" } })).body.side, "buy");
  assert.equal((await call("GET", "/api/pad/quote", { query: { id: made.id, side: "hold", amount: "1" } })).status, 400);
  assert.equal((await call("GET", "/api/pad/meta/" + made.id + ".json")).body.symbol, "ZCLASSIC");
  assert.equal((await call("GET", "/api/pad/image/" + made.id)).status, 404);
  assert.equal((await call("POST", "/api/pad/coins", { body: null })).body.error.code, "bad-json");
  assert.equal((await call("POST", "/api/pad/coins", { body: { name: "A" } })).body.error.code, "bad-name");
  assert.equal((await call("GET", "/api/pad/coins/extra")).status, 404);
  assert.equal((await call("POST", "/api/pad")).status, 405);
  assert.equal((await call("GET", "/api/pad/send")).status, 405);
  assert.equal((await call("POST", "/api/pad/send", { body: { transaction: "!!" } })).body.error.code, "bad-transaction");
  assert.equal((await call("GET", "/api/pad/tick")).status, 401);
  assert.equal((await call("GET", "/api/pad/tick", { auth: "Bearer clock" })).status, 200);
  // Every answer is JSON with no empty field.
  for (const p of ["/api/pad", "/api/pad/coins"]) assert.ok(!JSON.stringify((await call("GET", p)).body).includes("null"), p);
  let last;
  for (let i = 0; i < 12; i++) last = await call("POST", "/api/pad/coins", { body: { name: "A" }, ip: "9.9.9.9" });
  assert.equal(last.status, 429);
  // With a picture.
  const png = "data:image/png;base64," + Buffer.alloc(400, 7).toString("base64"), launcher = address(99);
  s.chain.fund(launcher, SOL);
  const withPicture = await call("POST", "/api/pad/coins", { body: { name: "Pictured", symbol: "PIC", launcher, payout: Z.randomKeys().address, image: png }, ip: "2.2.2.2" });
  assert.equal(withPicture.status, 200);
  const img = await call("GET", "/api/pad/image/" + withPicture.body.id);
  assert.equal(img.status, 200); assert.equal(img.headers["content-type"], "image/png"); assert.equal(img.body.length, 400);
});

test("no layer, no launchpad", async () => {
  const pad = createPad({ store: memoryDocs(), chain: fakePadChain(), layer: null, seeds: padSeeds(SECRET), site: "https://pad.test", addressOf: fakeAddressOf });
  assert.deepEqual(await pad.status(), { open: false, mode: "closed" });
  const api = createPadApi({ pad });
  assert.equal((await api({ method: "GET", path: "/api/pad/coins" })).status, 404);
  assert.equal((await createPadApi({ pad: null })({ method: "GET", path: "/api/pad" })).status, 404);
});
