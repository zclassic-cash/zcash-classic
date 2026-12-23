import test from "node:test";
import assert from "node:assert/strict";
import * as Z from "../core/stealth.mjs";
import * as L from "../core/layer.mjs";
import * as T from "../core/tx.mjs";
import { createLayer, operatorKeys, memoryStore, fakeSolana, credited } from "../server/layer.mjs";
import { createApp } from "../server/app.mjs";

const SOL = 1_000_000_000n;
function setup(extra = {}) {
  let clock = 1_800_000_000_000;
  const solana = fakeSolana(), store = memoryStore();
  const keys = operatorKeys(new Uint8Array(32).fill(7));
  const layer = createLayer({ store, solana, keys, mode: "dev", now: () => (clock += 1000), ...extra });
  return { layer, solana, store, keys, later: (ms) => (clock += ms) };
}
// A user: a private address, and a way to find what the layer holds for it.
async function wallet(layer) {
  const keys = Z.randomKeys();
  return {
    keys,
    async holdings() {
      const { blocks } = await layer.blocks(1, 200);
      const { state } = L.replay(blocks, layer.chain);
      const out = [];
      for (const b of blocks) for (const tx of b.entries) {
        if (!tx.hint) continue;
        const hit = await Z.readPayment(tx.hint, keys);
        if (hit && hit.oneTimeAddress === tx.to) out.push({ ...hit, scalar: Z.oneTimeScalar(keys.s, hit.tweak), ...(state.accounts.get(tx.to) || { balance: 0n, nonce: 0 }) });
      }
      return out;
    },
  };
}

test("the vault and the anchor key come from one secret, and differ", () => {
  const a = operatorKeys(new Uint8Array(32).fill(7)), b = operatorKeys("07".repeat(32)), c = operatorKeys(new Uint8Array(32).fill(8));
  assert.equal(a.vault.address, b.vault.address);
  assert.notEqual(a.vault.address, a.anchor.address);
  assert.notEqual(a.vault.address, c.vault.address);
  assert.throws(() => operatorKeys("abcd"));
});

test("enter, pay, exit: the whole path, and anyone can replay it", async () => {
  const { layer, solana, later } = setup();
  const alice = await wallet(layer), bob = await wallet(layer);

  // Alice moves 2 SOL in, to a one-time address of her own.
  const mine = await Z.preparePayment(alice.keys.address, "my entry");
  solana.enter(layer.vault, mine.oneTimeAddress, 2n * SOL, mine.memo);
  let t = await layer.tick();
  assert.equal(t.entered, 1);
  assert.equal(t.anchored, true);
  let [a] = await alice.holdings();
  assert.equal(a.balance, 2n * SOL);
  assert.equal(a.note, "my entry");

  // She pays Bob 0.5 SOL inside the layer. No fee.
  const forBob = await Z.preparePayment(bob.keys.address, "rent");
  const pay = L.signPay({ scalar: a.scalar, to: forBob.oneTimeAddress, lamports: SOL / 2n, nonce: a.nonce, hint: forBob.memo, chain: layer.chain });
  const done = await layer.submit(pay);
  assert.equal(done.height, 2);
  [a] = await alice.holdings();
  let [b] = await bob.holdings();
  assert.equal(a.balance, 3n * SOL / 2n);
  assert.equal(b.balance, SOL / 2n);
  assert.equal(b.note, "rent");
  assert.equal((await alice.holdings()).length, 1, "Alice does not see Bob's payment as hers");

  // The same entry cannot be used twice, and a stranger cannot spend Alice's address.
  await assert.rejects(layer.submit(pay), { code: "bad-nonce" });
  const thief = L.signPay({ scalar: Z.randomKeys().s, to: forBob.oneTimeAddress, lamports: 1n, nonce: 1, chain: layer.chain });
  await assert.rejects(layer.submit({ ...thief, from: a.oneTimeAddress }), { code: "bad-signature" });
  await assert.rejects(layer.submit({ ...pay, nonce: 1 }), { code: "bad-signature" });
  await assert.rejects(layer.submit(L.signPay({ scalar: a.scalar, to: forBob.oneTimeAddress, lamports: 5n * SOL, nonce: 1, chain: layer.chain })), { code: "not-enough" });
  await assert.rejects(layer.submit({ kind: "enter", solana: "x", to: a.oneTimeAddress, lamports: "5" }), { code: "bad-entry" });

  // Bob exits to a Solana address. The vault pays it once, even if the operator runs twice.
  const home = Z.base58.encode(Z.publicOf(Z.randomKeys().s));
  await assert.rejects(layer.submit(L.signExit({ scalar: b.scalar, solanaTo: home, lamports: 1000n, nonce: 0, chain: layer.chain })), { code: "too-small" });
  await layer.submit(L.signExit({ scalar: b.scalar, solanaTo: home, lamports: SOL / 2n, nonce: 0, chain: layer.chain }));
  let s = await layer.status();
  assert.equal(s.leaving.count, 1);
  assert.equal(s.inside, (3n * SOL / 2n).toString());
  t = await layer.tick();
  assert.equal(t.paid, 1);
  await layer.tick();
  assert.equal(await solana.balance(home), SOL / 2n - L.EXIT_FEE);
  assert.equal(await solana.balance(layer.vault), 3n * SOL / 2n, "the vault holds exactly what is inside");
  later(20_000); // the vault balance is read from Solana at most every ten seconds
  s = await layer.status();
  assert.equal(s.leaving.count, 0);
  assert.equal(s.heldOnSolana, s.inside);
  assert.equal([...solana.sent.values()].filter((i) => i.from).length, 1, "one Solana payment for one exit");

  // Anyone can replay the blocks and land on the same head.
  const { blocks, hash, height } = await layer.blocks(1, 200);
  const { state, head } = L.replay(blocks, layer.chain);
  assert.equal(head.hash, hash);
  assert.equal(head.height, height);
  assert.equal(state.inside, 3n * SOL / 2n);
  assert.equal(s.anchor.hash, hash);
  const kinds = blocks.flatMap((x) => x.entries.map((e) => e.kind));
  assert.deepEqual(kinds, ["enter", "pay", "exit", "receipt"]);

  // A block that was touched does not replay.
  const forged = structuredClone(blocks);
  forged[1].entries[0].lamports = "600000000";
  assert.throws(() => L.replay(forged, layer.chain));
  const reordered = [blocks[0], blocks[2]];
  assert.throws(() => L.replay(reordered, layer.chain), { code: "bad-height" });
  assert.throws(() => L.replay(blocks, L.chainOf(home)), "another layer's blocks are refused");
});

test("an entry signed for one layer means nothing in another", async () => {
  const one = setup(), two = setup({ keys: operatorKeys(new Uint8Array(32).fill(9)) });
  assert.notEqual(one.layer.chain, two.layer.chain);
  for (const x of [one, two]) {
    const k = Z.randomKeys(), p = await Z.preparePayment(k.address);
    x.solana.enter(x.layer.vault, p.oneTimeAddress, SOL, p.memo);
    await x.layer.tick();
    x.scalar = Z.oneTimeScalar(k.s, (await Z.readPayment(p.memo, k)).tweak);
  }
  const to = Z.base58.encode(Z.publicOf(5n));
  const tx = L.signPay({ scalar: one.scalar, to, lamports: 1n, nonce: 0, chain: one.layer.chain });
  await assert.rejects(two.layer.submit(tx));
  await one.layer.submit(tx);
});

test("Solana transfers without a usable memo are left alone, and none is counted twice", async () => {
  const { layer, solana } = setup();
  const to = Z.base58.encode(Z.publicOf(11n));
  solana.enter(layer.vault, to, SOL);
  await layer.tick();
  await layer.tick();
  await layer.tick();
  const s = await layer.status();
  assert.equal(s.inside, SOL.toString());
  assert.equal(s.height, 1);
  assert.equal(L.readEnterMemo("hello"), null);
  assert.equal(L.readEnterMemo("[1] zcd:1:notanaddress"), null);
  assert.deepEqual(L.readEnterMemo("[1] " + L.enterMemo(to)), { to, hint: "" });
});

test("two operators at once: one waits, nothing is paid twice", async () => {
  const { layer, solana, store, keys } = setup();
  const twin = createLayer({ store, solana, keys, mode: "dev" });
  const k = Z.randomKeys(), p = await Z.preparePayment(k.address);
  solana.enter(layer.vault, p.oneTimeAddress, SOL, p.memo);
  const [x, y] = await Promise.all([layer.tick(), twin.tick()]);
  assert.ok(x.busy || y.busy, "the second one finds the lease taken");
  const scalar = Z.oneTimeScalar(k.s, (await Z.readPayment(p.memo, k)).tweak);
  const home = Z.base58.encode(Z.publicOf(77n));
  await layer.submit(L.signExit({ scalar, solanaTo: home, lamports: SOL, nonce: 0, chain: layer.chain }));
  await layer.tick(); await layer.tick();
  assert.equal(await solana.balance(home), SOL - L.EXIT_FEE);
  assert.equal(await solana.balance(layer.vault), 0n);
});

test("what a Solana transaction added to the vault is read from its balances", () => {
  const tx = { meta: { err: null, preBalances: [10, 5, 1], postBalances: [3, 11, 1] }, transaction: { message: { accountKeys: [{ pubkey: "payer" }, { pubkey: "vault" }, { pubkey: "memo" }] } } };
  assert.equal(credited(tx, "vault"), 6n);
  assert.equal(credited(tx, "payer"), 0n);
  assert.equal(credited(tx, "absent"), 0n);
  assert.equal(credited({ ...tx, meta: { ...tx.meta, err: {} } }, "vault"), 0n);
  assert.equal(credited(null, "vault"), 0n);
});

test("the exit transfer is an ordinary Solana transaction from the vault", async () => {
  const { Transaction } = await import("@solana/web3.js");
  const { layer, solana } = setup();
  const k = Z.randomKeys(), p = await Z.preparePayment(k.address);
  solana.enter(layer.vault, p.oneTimeAddress, SOL, p.memo);
  await layer.tick();
  const scalar = Z.oneTimeScalar(k.s, (await Z.readPayment(p.memo, k)).tweak);
  const home = Z.base58.encode(Z.publicOf(123n));
  const sent = await layer.submit(L.signExit({ scalar, solanaTo: home, lamports: SOL, nonce: 0, chain: layer.chain }));
  let bytes;
  const real = solana.send;
  solana.send = async (b, info) => { if (info.from) bytes = b; return real(b, info); };
  await layer.tick();
  const tx = Transaction.from(Buffer.from(bytes));
  assert.equal(tx.feePayer.toBase58(), layer.vault);
  assert.ok(tx.verifySignatures());
  assert.equal(tx.instructions[0].keys[1].pubkey.toBase58(), home);
  assert.equal(tx.instructions[0].data.readBigUInt64LE(4), SOL - L.EXIT_FEE);
  assert.equal(tx.instructions[1].data.toString(), L.EXIT_PREFIX + sent.id);
});

test("the API: closed without an operator, open with one", async () => {
  const closed = createApp({ fetchImpl: async () => { throw new Error("no network in tests"); } });
  assert.deepEqual(JSON.parse((await closed({ method: "GET", path: "/api/layer" })).body), { open: false });
  assert.equal((await closed({ method: "GET", path: "/api/layer/blocks" })).status, 404);

  const { layer } = setup();
  const app = createApp({ layer, tickSecret: "s3cret", fetchImpl: async () => { throw new Error("no network in tests"); } });
  const get = async (path, query) => { const r = await app({ method: "GET", path, query }); return { status: r.status, ...JSON.parse(r.body) }; };
  const post = async (path, body, auth) => { const r = await app({ method: "POST", path, body, auth }); return { status: r.status, ...JSON.parse(r.body) }; };
  const k = Z.randomKeys(), p = await Z.preparePayment(k.address, "hi");
  assert.equal((await post("/api/layer/tick", {})).status, 401);
  assert.equal((await post("/api/layer/dev/enter", { to: p.oneTimeAddress, lamports: "1000000000", hint: p.memo })).status, 200);
  const s = await get("/api/layer");
  assert.equal(s.open, true);
  assert.equal(s.height, 1);
  assert.equal(s.inside, "1000000000");
  const scalar = Z.oneTimeScalar(k.s, (await Z.readPayment(p.memo, k)).tweak);
  const to = Z.base58.encode(Z.publicOf(9n));
  const ok = await post("/api/layer/entries", L.signPay({ scalar, to, lamports: 5n, nonce: 0, chain: s.chain }));
  assert.equal(ok.status, 200);
  assert.equal(ok.height, 2);
  const again = await post("/api/layer/entries", L.signPay({ scalar, to, lamports: 5n, nonce: 0, chain: s.chain }));
  assert.equal(again.status, 400);
  assert.equal(again.error.code, "bad-nonce");
  assert.equal((await post("/api/layer/entries", [1])).status, 400);
  const b = await get("/api/layer/blocks", { from: "1" });
  assert.equal(b.blocks.length, 2);
  assert.equal(L.replay(b.blocks, s.chain).head.hash, b.hash);
  assert.equal((await post("/api/layer/tick", {}, "Bearer s3cret")).status, 200);
});
