import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as Z from "../core/stealth.mjs";
import * as L from "../core/layer.mjs";
import * as Q from "../core/quantum.mjs";
import { createLayer, operatorKeys, memoryStore, fakeSolana } from "../server/layer.mjs";

const SOL = 1_000_000_000n;
function setup() {
  let clock = 1_800_000_000_000;
  const solana = fakeSolana();
  const layer = createLayer({ store: memoryStore(), solana, keys: operatorKeys(new Uint8Array(32).fill(7)), mode: "dev", now: () => (clock += 1000) });
  return { layer, solana, later: (ms) => (clock += ms) };
}
const stateOf = async (layer) => L.replay((await layer.blocks(1, 200)).blocks, layer.chain).state;
// Someone with a private address and SOL inside the layer.
async function funded(layer, solana, lamports) {
  const keys = Z.randomKeys(), p = await Z.preparePayment(keys.address);
  solana.enter(layer.vault, p.oneTimeAddress, lamports, p.memo);
  await layer.tick();
  const hit = await Z.readPayment(p.memo, keys);
  return { keys, address: p.oneTimeAddress, scalar: Z.oneTimeScalar(keys.s, hit.tweak) };
}

test("a post-quantum key comes back from its recovery code, and only from it", () => {
  const a = Q.create(), b = Q.create();
  assert.match(a.address, /^zcq1[a-z0-9]{50,}$/);
  assert.match(a.code, /^zcqkey1[a-z0-9]{50,}$/);
  assert.notEqual(a.address, b.address);
  const again = Q.fromCode("  " + a.code.toUpperCase() + " ");
  assert.equal(again.address, a.address);
  assert.deepEqual(again.publicKey, a.publicKey);
  assert.equal(a.publicKey.length, Q.PUBLIC_KEY_BYTES);
  assert.throws(() => Q.fromCode(a.address), /recovery code/);
  assert.throws(() => Q.fromCode(a.code.slice(0, -1) + (a.code.endsWith("q") ? "p" : "q")), /recovery code/);
  assert.equal(Q.isAddress(a.code), false);
  assert.equal(Q.isAddress(a.address.slice(0, -1) + (a.address.endsWith("q") ? "p" : "q")), false, "one wrong character is caught");

  const message = new TextEncoder().encode("entry"), sig = Q.sign(message, a.secretKey);
  assert.equal(sig.length, Q.SIGNATURE_BYTES);
  assert.equal(Q.verify(sig, message, a.publicKey), true);
  assert.equal(Q.verify(sig, message, b.publicKey), false);
  const flipped = Uint8Array.from(sig); flipped[100] ^= 1;
  assert.equal(Q.verify(flipped, message, a.publicKey), false);
  assert.equal(Q.verify(sig, new TextEncoder().encode("entrz"), a.publicKey), false);
});

test("SOL goes behind a post-quantum address, moves with ML-DSA signatures, and comes back out", async () => {
  const { layer, solana, later } = setup();
  const alice = await funded(layer, solana, 2n * SOL);
  const vault = Q.create(), friend = Q.create();

  // Alice's one-time address moves 1.5 SOL behind her post-quantum address.
  const lock = L.signLock({ scalar: alice.scalar, to: vault.address, lamports: 3n * SOL / 2n, nonce: 0, chain: layer.chain });
  await layer.submit(lock);
  let state = await stateOf(layer);
  assert.equal(state.quantum.get(vault.address).balance, 3n * SOL / 2n);
  assert.equal(state.accounts.get(alice.address).balance, SOL / 2n);
  assert.equal(state.inside, 2n * SOL, "nothing left the layer");
  await assert.rejects(layer.submit(lock), { code: "bad-nonce" });

  // The one-time key that moved it in cannot move it out again: only the ML-DSA key can.
  const stolen = L.signPay({ scalar: alice.scalar, to: alice.address, lamports: 1n, nonce: 1, chain: layer.chain });
  await assert.rejects(layer.submit({ ...stolen, from: vault.address }), { code: "bad-address" });
  const other = L.signQuantumPay({ keys: friend, to: friend.address, lamports: 1n, nonce: 0, chain: layer.chain });
  await assert.rejects(layer.submit({ ...other, from: vault.address, to: friend.address }), { code: "bad-signature" }, "another key cannot sign for this address");

  // She pays a friend's post-quantum address.
  const pay = L.signQuantumPay({ keys: vault, to: friend.address, lamports: SOL / 2n, nonce: 0, chain: layer.chain });
  assert.equal(JSON.stringify(pay).length < 12_000, true, "an entry with its key and signature fits in one request");
  await layer.submit(pay);
  await assert.rejects(layer.submit(pay), { code: "bad-nonce" });
  await assert.rejects(layer.submit({ ...pay, nonce: 1 }), { code: "bad-signature" });
  await assert.rejects(layer.submit({ ...L.signQuantumPay({ keys: vault, to: friend.address, lamports: SOL / 2n, nonce: 1, chain: layer.chain }), lamports: String(SOL) }), { code: "bad-signature" });
  await assert.rejects(layer.submit(L.signQuantumPay({ keys: vault, to: friend.address, lamports: 5n * SOL, nonce: 1, chain: layer.chain })), { code: "not-enough" });
  await assert.rejects(layer.submit(L.signQuantumPay({ keys: vault, to: vault.address, lamports: 1n, nonce: 1, chain: layer.chain })), { code: "same-address" });
  const cut = { ...L.signQuantumPay({ keys: vault, to: friend.address, lamports: 1n, nonce: 1, chain: layer.chain }) };
  await assert.rejects(layer.submit({ ...cut, sig: cut.sig.slice(0, 400) }), { code: "bad-signature" });
  await assert.rejects(layer.submit({ ...cut, pub: undefined }), { code: "bad-signature" });

  // The friend pays a private address: a fresh one-time address that only its owner can find.
  const bob = Z.randomKeys(), forBob = await Z.preparePayment(bob.address, "thanks");
  await layer.submit(L.signQuantumPay({ keys: friend, to: forBob.oneTimeAddress, lamports: SOL / 4n, nonce: 0, hint: forBob.memo, chain: layer.chain }));
  state = await stateOf(layer);
  assert.equal(state.accounts.get(forBob.oneTimeAddress).balance, SOL / 4n);
  assert.equal((await Z.readPayment(forBob.memo, bob)).note, "thanks");

  // And Alice takes the rest back to Solana. The vault pays it once.
  const home = Z.base58.encode(Z.publicOf(Z.randomKeys().s));
  await assert.rejects(layer.submit(L.signQuantumExit({ keys: vault, solanaTo: home, lamports: 1000n, nonce: 1, chain: layer.chain })), { code: "too-small" });
  await layer.submit(L.signQuantumExit({ keys: vault, solanaTo: home, lamports: SOL, nonce: 1, chain: layer.chain }));
  assert.equal((await layer.tick()).paid, 1);
  await layer.tick();
  assert.equal(await solana.balance(home), SOL - L.EXIT_FEE);
  later(20_000);
  const s = await layer.status();
  assert.equal(s.inside, SOL.toString());
  assert.equal(s.heldOnSolana, s.inside);
  assert.deepEqual(s.quantum, { scheme: "ML-DSA-65", standard: "FIPS 204", addresses: 1, lamports: (SOL / 4n).toString() });

  // Anyone replays it all, signatures included, and a touched signature stops the replay.
  const { blocks, hash } = await layer.blocks(1, 200);
  const { head, state: end } = L.replay(blocks, layer.chain);
  assert.equal(head.hash, hash);
  assert.equal(end.quantum.get(vault.address).balance, 0n);
  assert.equal(end.quantum.get(friend.address).balance, SOL / 4n);
  assert.deepEqual(blocks.flatMap((b) => b.entries.map((e) => e.kind)), ["enter", "lock", "qpay", "qpay", "qexit", "receipt"]);
  const forged = structuredClone(blocks), at = forged.findIndex((b) => b.entries[0].kind === "qpay");
  forged[at].entries[0].sig = forged[at + 1].entries[0].sig;
  assert.throws(() => L.replay(forged, layer.chain), { code: "bad-signature" });

  // What is kept between two runs gives the same state hash back.
  assert.equal(L.stateRoot(L.importState(JSON.parse(JSON.stringify(L.exportState(end))))), L.stateRoot(end));
});

test("the first block sealed on mainnet still replays, hash for hash", () => {
  const { chain, block } = JSON.parse(readFileSync(new URL("./fixtures/first-block.json", import.meta.url), "utf8"));
  const { head, state } = L.replay([block], chain);
  assert.equal(head.hash, "72UShz2drJmBZda4bkRJvgGZzPr4Kumsg4tKL3eRsiWB");
  assert.equal(L.stateRoot(state), "71Eugr3VGDDSPgk7gB7Be2vcA3b8rvArqD9SxBhVHfLq");
  assert.equal(state.quantum.size, 0);
});
