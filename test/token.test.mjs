import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as Z from "../core/stealth.mjs";
import * as L from "../core/layer.mjs";
import * as T from "../core/tx.mjs";
import { createLayer, operatorKeys, memoryStore, fakeSolana, tokenCredited } from "../server/layer.mjs";

const SOL = 1_000_000_000n, ONE = 1_000_000n; // one token, with 6 decimals
const MINT = Z.base58.encode(Z.publicOf(Z.randomKeys().s));
function setup(extra = {}) {
  let clock = 1_800_000_000_000;
  const solana = fakeSolana();
  const layer = createLayer({ store: memoryStore(), solana, keys: operatorKeys(new Uint8Array(32).fill(7)), mode: "dev", now: () => (clock += 1000), token: { mint: MINT, decimals: 6, symbol: "TEST" }, ...extra });
  return { layer, solana, later: (ms) => (clock += ms) };
}
const stateOf = async (layer) => L.replay((await layer.blocks(1, 200)).blocks, layer.chain).state;
const person = async () => { const keys = Z.randomKeys(); return { keys, pay: (note) => Z.preparePayment(keys.address, note), scalar: async (memo) => Z.oneTimeScalar(keys.s, (await Z.readPayment(memo, keys)).tweak) }; };

test("amounts with decimals, and the token account of a wallet", () => {
  assert.equal(T.textToUnits("12.5", 6), 12_500_000n);
  assert.equal(T.textToUnits("1000", 6), 1000n * ONE);
  assert.equal(T.textToUnits(".000001", 6), 1n);
  assert.throws(() => T.textToUnits("1.0000001", 6));
  assert.throws(() => T.textToUnits("abc", 6));
  assert.equal(T.unitsToText(12_500_000n, 6), "12.5");
  assert.equal(T.unitsToText(1_234_567_890_000n, 6), "1,234,567.89");
  assert.equal(T.unitsToText(0n, 6), "0");
  // a pair read on Solana mainnet: this wallet's token account for this mint is this address
  assert.equal(Z.base58.encode(T.tokenAccount("6ePaxDAUjxgvPK6dBpkazQBjekoWxfNhiXFPBzbWByEr", "GA8v1o5FMpfBmxReMVN9X4suiE99YGkSbTwqCwiZCASH")).slice(0, 10), "3mDfp92F6o");
  // the transfer instruction names the mint and the decimals, so the token program refuses another token
  const ix = T.tokenTransferIx({ from: MINT, mint: MINT, to: MINT, authority: MINT, amount: 5n, decimals: 6 });
  assert.deepEqual([...ix.data], [12, 5, 0, 0, 0, 0, 0, 0, 0, 6]);
  assert.deepEqual(ix.keys.map((k) => [k.signer, k.writable]), [[false, true], [false, false], [false, true], [true, false]]);
});

test("what a Solana transaction added to a token account is read from the balances Solana recorded", () => {
  const tx = (pre, post, err = null) => ({ meta: { err, preTokenBalances: pre, postTokenBalances: post }, transaction: { message: { accountKeys: [{ pubkey: "payer" }, { pubkey: "vault-account" }, { pubkey: "other" }] } } });
  const bal = (accountIndex, mint, amount) => ({ accountIndex, mint, uiTokenAmount: { amount } });
  assert.equal(tokenCredited(tx([bal(1, MINT, "100")], [bal(1, MINT, "350")]), "vault-account", MINT), 250n);
  assert.equal(tokenCredited(tx([], [bal(1, MINT, "40")]), "vault-account", MINT), 40n, "a token account opened by this very transaction");
  assert.equal(tokenCredited(tx([bal(1, MINT, "100")], [bal(1, MINT, "60")]), "vault-account", MINT), 0n, "tokens leaving count for nothing");
  assert.equal(tokenCredited(tx([], [bal(1, "another-mint", "40")]), "vault-account", MINT), 0n, "another token counts for nothing");
  assert.equal(tokenCredited(tx([], [bal(2, MINT, "40")]), "vault-account", MINT), 0n, "another account counts for nothing");
  assert.equal(tokenCredited(tx([], [bal(1, MINT, "40")], { InstructionError: [0, "Custom"] }), "vault-account", MINT), 0n, "a failed transaction counts for nothing");
});

test("the token enters, moves between one-time addresses at no cost, and exits back to Solana", async () => {
  const { layer, solana, later } = setup();
  const alice = await person(), bob = await person();
  assert.equal(layer.token.mint, MINT);

  // Alice sends 50,000 tokens to the vault's token account, to a one-time address of hers.
  const mine = await alice.pay("my tokens");
  solana.enterToken(layer.token.account, mine.oneTimeAddress, 50_000n * ONE, mine.memo);
  let t = await layer.tick();
  assert.equal(t.tokenEntered, 1);
  let state = await stateOf(layer);
  assert.equal(state.token.mint, MINT);
  assert.equal(state.token.accounts.get(mine.oneTimeAddress), 50_000n * ONE);
  assert.equal(state.inside, 0n, "no SOL is involved");
  const a = await alice.scalar(mine.memo);

  // She pays Bob 12,000 tokens inside the layer. No fee, and she holds no SOL there at all.
  const forBob = await bob.pay("for you");
  const pay = L.signTokenPay({ scalar: a, to: forBob.oneTimeAddress, amount: 12_000n * ONE, nonce: 0, hint: forBob.memo, chain: layer.chain });
  await layer.submit(pay);
  state = await stateOf(layer);
  assert.equal(state.token.accounts.get(mine.oneTimeAddress), 38_000n * ONE);
  assert.equal(state.token.accounts.get(forBob.oneTimeAddress), 12_000n * ONE);
  assert.equal((await Z.readPayment(forBob.memo, bob.keys)).note, "for you");
  assert.equal(await Z.readPayment(forBob.memo, alice.keys), null, "only Bob can tell this payment is his");

  // What must be refused.
  await assert.rejects(layer.submit(pay), { code: "bad-nonce" });
  await assert.rejects(layer.submit({ ...pay, nonce: 1 }), { code: "bad-signature" });
  await assert.rejects(layer.submit({ ...L.signTokenPay({ scalar: a, to: forBob.oneTimeAddress, amount: 1n, nonce: 1, chain: layer.chain }), amount: "5" }), { code: "bad-signature" });
  await assert.rejects(layer.submit(L.signTokenPay({ scalar: a, to: forBob.oneTimeAddress, amount: 99_000n * ONE, nonce: 1, chain: layer.chain })), { code: "not-enough" });
  await assert.rejects(layer.submit(L.signTokenPay({ scalar: a, to: mine.oneTimeAddress, amount: 1n, nonce: 1, chain: layer.chain })), { code: "same-address" });
  await assert.rejects(layer.submit({ kind: "tenter", solana: "x", mint: MINT, to: mine.oneTimeAddress, amount: "5" }), { code: "bad-entry" }, "nobody credits tokens by asking");
  // a SOL entry signed for the same counter cannot be replayed as a token entry, and the other way round
  await assert.rejects(layer.submit({ ...L.signPay({ scalar: a, to: forBob.oneTimeAddress, lamports: 1n, nonce: 1, chain: layer.chain }), kind: "tpay", amount: "1" }), { code: "bad-signature" });
  await assert.rejects(layer.submit(L.signPay({ scalar: a, to: forBob.oneTimeAddress, lamports: 1n, nonce: 1, chain: layer.chain })), { code: "not-enough" }, "tokens are not SOL");

  // Bob exits to a wallet that holds the token. The vault's token account pays it once; the anchor key pays the fee.
  const b = await bob.scalar(forBob.memo), home = Z.base58.encode(Z.publicOf(Z.randomKeys().s)), homeAccount = Z.base58.encode(T.tokenAccount(home, MINT));
  await assert.rejects(layer.submit(L.signTokenExit({ scalar: b, solanaTo: home, amount: 10n * ONE, nonce: 0, chain: layer.chain })), { code: "too-small" });
  solana.closed.add(homeAccount);
  await assert.rejects(layer.submit(L.signTokenExit({ scalar: b, solanaTo: home, amount: 12_000n * ONE, nonce: 0, chain: layer.chain })), { code: "no-token-account" });
  solana.closed.delete(homeAccount);
  await layer.submit(L.signTokenExit({ scalar: b, solanaTo: home, amount: 12_000n * ONE, nonce: 0, chain: layer.chain }));
  let s = await layer.status();
  assert.deepEqual([s.token.leaving.count, s.token.inside], [1, (38_000n * ONE).toString()]);
  t = await layer.tick();
  assert.equal(t.tokenPaid, 1);
  await layer.tick();
  assert.equal(await solana.tokenBalance(homeAccount), 12_000n * ONE, "the whole amount arrives: no fee is taken from it");
  assert.equal(await solana.tokenBalance(layer.token.account), 38_000n * ONE);
  assert.equal(await solana.balance(layer.vault), 0n, "the vault's SOL is not touched");
  later(20_000);
  s = await layer.status();
  assert.deepEqual([s.token.symbol, s.token.leaving.count, s.token.heldOnSolana, s.token.covered, s.token.addresses], ["TEST", 0, (38_000n * ONE).toString(), true, 1]);
  assert.equal(JSON.stringify(s).includes("null"), false);
  assert.equal([...solana.sent.values()].filter((i) => i.token).length, 1, "one Solana payment for one exit");

  // Anyone replays it all.
  const { blocks, hash } = await layer.blocks(1, 200);
  const { head, state: end } = L.replay(blocks, layer.chain);
  assert.equal(head.hash, hash);
  assert.deepEqual(blocks.flatMap((x) => x.entries.map((e) => e.kind)), ["tenter", "tpay", "texit", "treceipt"]);
  let sum = 0n; for (const v of end.token.accounts.values()) sum += v;
  assert.equal(sum, end.token.inside);
  assert.equal(L.stateRoot(L.importState(JSON.parse(JSON.stringify(L.exportState(end))))), L.stateRoot(end));
  const forged = structuredClone(blocks); forged[1].entries[0].amount = "13000000000";
  assert.throws(() => L.replay(forged, layer.chain));
  const other = structuredClone(blocks); other[0].entries[0].mint = Z.base58.encode(Z.publicOf(Z.randomKeys().s));
  assert.throws(() => L.replay(other, layer.chain), "the mint is part of what the block hash covers");
});

test("SOL and the token live side by side, and a layer holds one token only", async () => {
  const { layer, solana } = setup();
  const alice = await person(), p = await alice.pay();
  solana.enter(layer.vault, p.oneTimeAddress, SOL, p.memo);
  solana.enterToken(layer.token.account, p.oneTimeAddress, 5_000n * ONE, p.memo);
  await layer.tick();
  const a = await alice.scalar(p.memo), friend = await person(), q = await friend.pay();
  // one counter per address, whatever it signs
  await layer.submit(L.signPay({ scalar: a, to: q.oneTimeAddress, lamports: SOL / 4n, nonce: 0, hint: q.memo, chain: layer.chain }));
  await assert.rejects(layer.submit(L.signTokenPay({ scalar: a, to: q.oneTimeAddress, amount: ONE, nonce: 0, hint: q.memo, chain: layer.chain })), { code: "bad-nonce" });
  await layer.submit(L.signTokenPay({ scalar: a, to: q.oneTimeAddress, amount: ONE, nonce: 1, hint: q.memo, chain: layer.chain }));
  const state = await stateOf(layer);
  assert.deepEqual([state.accounts.get(q.oneTimeAddress).balance, state.token.accounts.get(q.oneTimeAddress)], [SOL / 4n, ONE]);
  assert.equal(state.accounts.get(p.oneTimeAddress).nonce, 2);
  // the rules refuse a second token
  const second = { kind: "tenter", solana: Z.base58.encode(new Uint8Array(64).fill(9)), mint: Z.base58.encode(Z.publicOf(Z.randomKeys().s)), to: p.oneTimeAddress, amount: "5" };
  assert.throws(() => L.apply(state, second, layer.chain), { code: "other-token" });

  // a layer without a token takes no token entry
  const bare = setup({ token: null });
  await assert.rejects(bare.layer.submit(L.signTokenPay({ scalar: a, to: q.oneTimeAddress, amount: ONE, nonce: 0, chain: bare.layer.chain })), { code: "bad-entry" });
  assert.equal((await bare.layer.status()).token, undefined);
  assert.equal((await bare.layer.tick()).tokenEntered, undefined);
});

test("the operator opens the vault's token account once, paid by the key that writes block hashes", async () => {
  const { layer, solana } = setup();
  solana.closed.add(layer.token.account);
  let t = await layer.tick();
  assert.equal(t.tokenOpened, true);
  const opened = [...solana.sent.values()].filter((i) => i.open);
  assert.deepEqual(opened.map((i) => i.open), [layer.token.account]);
  assert.equal((await layer.status()).token.vaultAccountOpen, false, "not noted as open until Solana shows it");
  t = await layer.tick();
  assert.equal(t.tokenOpened, false);
  assert.equal((await layer.status()).token.vaultAccountOpen, true);
  await layer.tick();
  assert.equal([...solana.sent.values()].filter((i) => i.open).length, 1, "and never again");
});

test("the first block sealed on mainnet still replays with the token rules in place", () => {
  const { chain, block } = JSON.parse(readFileSync(new URL("./fixtures/first-block.json", import.meta.url), "utf8"));
  const { head, state } = L.replay([block], chain);
  assert.equal(head.hash, "72UShz2drJmBZda4bkRJvgGZzPr4Kumsg4tKL3eRsiWB");
  assert.equal(state.token.mint, "");
});
