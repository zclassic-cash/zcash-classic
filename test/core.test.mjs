import { test } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { PublicKey, Transaction, SystemProgram } from "@solana/web3.js";
import * as Z from "../core/stealth.mjs";
import * as T from "../core/tx.mjs";

const te = new TextEncoder();
const seed = (n) => Uint8Array.from({ length: 64 }, (_, i) => (i * 7 + n) & 255);

test("keys are deterministic and the address round-trips", () => {
  const a = Z.keysFromSeed(seed(1)), b = Z.keysFromSeed(seed(1)), c = Z.keysFromSeed(seed(2));
  assert.equal(a.address, b.address);
  assert.notEqual(a.address, c.address);
  assert.match(a.address, /^zcc1[02-9ac-hj-np-z]+$/);
  const d = Z.decodeAddress(a.address);
  assert.deepEqual(d.S, a.S);
  assert.deepEqual(d.V, a.V);
  assert.deepEqual(Z.decodeAddress(a.address.toUpperCase()).S, a.S);
});

test("the same wallet signature always gives the same address", () => {
  const sig = Uint8Array.from({ length: 64 }, (_, i) => i);
  assert.equal(Z.keysFromSignature(sig).address, Z.keysFromSignature(sig).address);
  assert.throws(() => Z.keysFromSignature(new Uint8Array(63)));
});

test("bad addresses are refused", () => {
  const a = Z.keysFromSeed(seed(1)).address;
  const flipped = a.slice(0, 20) + (a[20] === "q" ? "p" : "q") + a.slice(21);
  for (const bad of ["", "hello", flipped, a.slice(0, -1), "zcc1qqqq", Z.keysFromSeed(seed(1)).viewKey, "11111111111111111111111111111111"]) {
    assert.throws(() => Z.decodeAddress(bad), undefined, bad);
  }
  // A key in the small subgroup must not pass.
  const low = new Uint8Array(32); low[0] = 1; // the identity
  assert.throws(() => Z.encodeAddress(low, Z.keysFromSeed(seed(1)).V));
  const order8 = Uint8Array.from(Buffer.from("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", "hex"));
  assert.throws(() => Z.encodeAddress(Z.keysFromSeed(seed(1)).S, order8));
});

test("a payment is found by its recipient, and by nobody else", async () => {
  const bob = Z.keysFromSeed(seed(3)), eve = Z.keysFromSeed(seed(4));
  const pay = await Z.preparePayment(bob.address, "rent, march ☂");
  assert.equal(pay.oneTime.length, 32);
  assert.ok(pay.memo.startsWith("zcc:1:"));
  const hit = await Z.readPayment(pay.memo, bob);
  assert.ok(hit);
  assert.equal(hit.oneTimeAddress, pay.oneTimeAddress);
  assert.equal(hit.note, "rent, march ☂");
  assert.equal(await Z.readPayment(pay.memo, eve), null);
  // Two payments to the same address never share anything visible.
  const again = await Z.preparePayment(bob.address, "rent, march ☂");
  assert.notEqual(again.oneTimeAddress, pay.oneTimeAddress);
  assert.notEqual(again.memo, pay.memo);
  assert.equal(again.memo.length, pay.memo.length);
  assert.equal((await Z.preparePayment(bob.address, "")).memo.length, pay.memo.length);
});

test("a viewing key finds payments and cannot spend them", async () => {
  const bob = Z.keysFromSeed(seed(5));
  const watcher = Z.decodeViewKey(bob.viewKey);
  assert.equal(watcher.address, bob.address);
  assert.equal(watcher.s, undefined);
  const pay = await Z.preparePayment(bob.address, "invoice 12");
  const hit = await Z.readPayment(pay.memo, watcher);
  assert.equal(hit.oneTimeAddress, pay.oneTimeAddress);
  assert.equal(hit.note, "invoice 12");
  assert.throws(() => Z.decodeViewKey(bob.address));
});

test("only the spend key opens the one-time address", async () => {
  const bob = Z.keysFromSeed(seed(6));
  const pay = await Z.preparePayment(bob.address);
  const hit = await Z.readPayment(pay.memo, bob);
  const p = Z.oneTimeScalar(bob.s, hit.tweak);
  assert.deepEqual(Z.publicOf(p), pay.oneTime);
  assert.notDeepEqual(Z.publicOf(Z.oneTimeScalar(Z.keysFromSeed(seed(7)).s, hit.tweak)), pay.oneTime);
});

test("a scalar signature is an ordinary ed25519 signature", async () => {
  const bob = Z.keysFromSeed(seed(8));
  const hit = await Z.readPayment((await Z.preparePayment(bob.address)).memo, bob);
  const p = Z.oneTimeScalar(bob.s, hit.tweak);
  const msg = te.encode("a message");
  const sig = Z.signWithScalar(msg, p);
  assert.equal(sig.length, 64);
  assert.ok(Z.verify(sig, msg, hit.oneTime));
  assert.ok(!Z.verify(sig, te.encode("another"), hit.oneTime));
  const key = await webcrypto.subtle.importKey("raw", hit.oneTime, { name: "Ed25519" }, false, ["verify"]);
  assert.ok(await webcrypto.subtle.verify({ name: "Ed25519" }, key, sig, msg)); // a second, independent verifier
  assert.deepEqual(Z.signWithScalar(msg, p), sig);
});

test("memos are pulled out of RPC text, and junk is ignored", async () => {
  const bob = Z.keysFromSeed(seed(9));
  const pay = await Z.preparePayment(bob.address, "x");
  assert.deepEqual(Z.memosIn("[194] " + pay.memo), [pay.memo]);
  assert.deepEqual(Z.memosIn("[10] hello; [194] " + pay.memo + "; [3] abc"), [pay.memo]);
  assert.deepEqual(Z.memosIn(null), []);
  for (const junk of ["zcc:1:", "zcc:1:" + "A".repeat(193), pay.memo.slice(0, -4), pay.memo + "AAAA", "zcc:1:!!!!"]) {
    assert.equal(await Z.readPayment(junk, bob), null, junk.slice(0, 20));
  }
  await assert.rejects(Z.preparePayment(bob.address, "\u00e9".repeat(60)));
});

test("a payment transaction reads back correctly in the Solana library", async () => {
  const bob = Z.keysFromSeed(seed(10));
  const pay = await Z.preparePayment(bob.address, "hi");
  const from = new PublicKey("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM");
  const blockhash = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
  const msg = T.paymentMessage({ from: from.toBase58(), oneTime: pay.oneTime, lamports: 10_000_000n, memo: pay.memo, blockhash });
  const tx = Transaction.from(T.wire(msg));
  assert.equal(tx.feePayer.toBase58(), from.toBase58());
  assert.equal(tx.recentBlockhash, blockhash);
  assert.equal(tx.instructions.length, 2);
  const [transfer, memo] = tx.instructions;
  assert.ok(transfer.programId.equals(SystemProgram.programId));
  assert.deepEqual(transfer.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), [[from.toBase58(), true, true], [pay.oneTimeAddress, false, true], [Z.REGISTRY_ADDRESS, false, false]]);
  assert.equal(transfer.data.readUInt32LE(0), 2);
  assert.equal(transfer.data.readBigUInt64LE(4), 10_000_000n);
  assert.equal(memo.programId.toBase58(), "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  assert.equal(memo.keys.length, 0);
  assert.equal(memo.data.toString("utf8"), pay.memo);
  assert.throws(() => T.paymentMessage({ from: from.toBase58(), oneTime: pay.oneTime, lamports: 1000n, memo: pay.memo, blockhash }));
});

test("a collection is signed by the one-time address and the library accepts the signature", async () => {
  const bob = Z.keysFromSeed(seed(11));
  const hit = await Z.readPayment((await Z.preparePayment(bob.address)).memo, bob);
  const to = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const out = T.collectTransaction({ scalar: Z.oneTimeScalar(bob.s, hit.tweak), to, balance: 10_000_000n, blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" });
  assert.equal(out.lamports, 9_995_000n);
  const tx = Transaction.from(out.bytes);
  assert.equal(tx.feePayer.toBase58(), hit.oneTimeAddress);
  assert.ok(tx.verifySignatures());
  assert.equal(tx.instructions[0].data.readBigUInt64LE(4), 9_995_000n);
  assert.equal(tx.instructions[0].keys[1].pubkey.toBase58(), to);
  assert.throws(() => T.collectTransaction({ scalar: 5n, to, balance: 5000n, blockhash: to }));
});

test("amounts are read and written exactly", () => {
  assert.equal(T.solToLamports("0.01"), 10_000_000n);
  assert.equal(T.solToLamports("1"), 1_000_000_000n);
  assert.equal(T.solToLamports("0,5"), 500_000_000n);
  assert.equal(T.solToLamports(".000000001"), 1n);
  for (const bad of ["", "abc", "1.0000000001", "-1", "1e3", "."]) assert.throws(() => T.solToLamports(bad), undefined, bad);
  assert.equal(T.lamportsToSol(9_995_000n), "0.009995");
  assert.equal(T.lamportsToSol(2_000_000_000n), "2");
});

test("the registry is a fixed address nobody generated a key for", () => {
  assert.equal(Z.REGISTRY.length, 32);
  assert.equal(new PublicKey(Z.REGISTRY).toBase58(), Z.REGISTRY_ADDRESS);
});
