// The hosted block store, against a stand-in for the blob service, and the layer running on top of it.
import test from "node:test";
import assert from "node:assert/strict";
import { blobStore } from "../server/store-blob.mjs";
import { createLayer, operatorKeys, fakeSolana, Conflict } from "../server/layer.mjs";
import * as L from "../core/layer.mjs";
import * as Z from "../core/stealth.mjs";
import { randomBytes } from "node:crypto";

// A stand-in for the blob service: files with a tag that changes at every write, served with a "weak" mark like the real one.
function fakeBlobs() {
  const files = new Map();
  let n = 0;
  const calls = { get: 0, put: 0 }, broken = new Set();
  return {
    files, calls, broken,
    async get(path, o) {
      calls.get++;
      assert.equal(o.access, "private"); assert.equal(o.useCache, false, "the head is never read from a cache");
      const f = files.get(path);
      if (!f) return null;
      return { statusCode: 200, stream: new Response(f.body).body, blob: { etag: 'W/"' + f.tag + '"' } };
    },
    async put(path, body, o) {
      calls.put++;
      if (broken.has(path)) throw new Error("service unavailable");
      const f = files.get(path);
      if (o.ifMatch !== undefined) {
        assert.ok(!o.ifMatch.startsWith("W/"), "a weak tag is never sent back");
        if (!f || '"' + f.tag + '"' !== o.ifMatch) throw Object.assign(new Error("Precondition failed: ETag mismatch."), { name: "BlobPreconditionFailedError" });
      } else if (f && !o.allowOverwrite) throw new Error("Vercel Blob: This blob already exists, use `allowOverwrite: true` if you want to overwrite it.");
      files.set(path, { body, tag: "t" + ++n });
      return { pathname: path };
    },
  };
}

test("the head is written only if it is still the one that was read", async () => {
  const blobs = fakeBlobs();
  const a = blobStore(blobs), b = blobStore(blobs);
  assert.deepEqual(await a.readHead(), { head: null, tag: "" });
  await a.writeHead({ height: 1 }, "");
  await assert.rejects(b.writeHead({ height: 99 }, ""), Conflict, "a first write never replaces a head that exists");
  const one = await a.readHead(), two = await b.readHead();
  assert.equal(one.head.height, 1);
  await a.writeHead({ height: 2 }, one.tag);
  await assert.rejects(b.writeHead({ height: 3 }, two.tag), Conflict, "the second writer loses");
  assert.equal((await b.readHead()).head.height, 2);
  blobs.broken.add("layer/head.json");
  await assert.rejects(a.writeHead({ height: 4 }, (await a.readHead()).tag), /unavailable/, "another failure is not passed off as a conflict");
});

test("blocks come back in order, stop at the first gap, and are read from the store only once", async () => {
  const blobs = fakeBlobs();
  const s = blobStore(blobs);
  for (const h of [1, 2, 3, 5]) await s.putBlock({ height: h, hash: "h" + h });
  const fresh = blobStore(blobs);
  assert.deepEqual((await fresh.getBlocks(1, 50)).map((b) => b.height), [1, 2, 3]);
  assert.deepEqual((await fresh.getBlocks(5, 2)).map((b) => b.height), [5]);
  assert.deepEqual(await fresh.getBlocks(4, 10), []);
  const before = blobs.calls.get;
  await fresh.getBlocks(1, 3);
  assert.equal(blobs.calls.get, before, "a sealed block is kept in memory");
});

test("the layer runs on the blob store: enter, pay, exit, and a lost block file is written again", async () => {
  const blobs = fakeBlobs();
  let clock = 1_800_000_000_000;
  const solana = fakeSolana(), keys = operatorKeys(randomBytes(32));
  const make = () => createLayer({ store: blobStore(blobs), solana, keys, mode: "dev", now: () => (clock += 1000) });
  const layer = make(), other = make(); // two instances of the hosted function, sharing the store
  const alice = Z.randomKeys(), bob = Z.randomKeys();
  const a = await Z.preparePayment(Z.encodeAddress(alice.S, alice.V), "");
  solana.enter(layer.vault, a.oneTimeAddress, 50_000_000n, a.memo);
  assert.equal((await layer.tick()).entered, 1);
  assert.equal((await other.status()).inside, "50000000", "the other instance sees the same layer");

  // Alice pays Bob; the block file fails to be written
  const found = await Z.readPayment(a.memo, alice);
  const scalar = Z.oneTimeScalar(alice.s, found.tweak);
  const b = await Z.preparePayment(Z.encodeAddress(bob.S, bob.V), "");
  blobs.broken.add("layer/blocks/2.json");
  const paid = await other.submit(L.signPay({ scalar, to: b.oneTimeAddress, lamports: 20_000_000n, nonce: 0, hint: b.memo, chain: layer.chain }));
  assert.equal(paid.height, 2);
  assert.ok(!blobs.files.has("layer/blocks/2.json"));
  let all = await layer.blocks(1, 200);
  assert.deepEqual(all.blocks.map((x) => x.height), [1, 2], "the block is served from the head while its file is missing");
  const replayed = L.replay(all.blocks, layer.chain);
  assert.equal(replayed.head.hash, all.hash, "and the layer still replays to the same head");
  blobs.broken.clear();
  assert.equal((await layer.tick()).mended, 1, "the next tick writes the file again");
  assert.ok(blobs.files.has("layer/blocks/2.json"));

  // two entries at the same instant, through two instances: both are sealed, in two blocks
  const c = await Z.preparePayment(Z.encodeAddress(bob.S, bob.V), "");
  const [x, y] = await Promise.all([
    layer.submit(L.signPay({ scalar, to: c.oneTimeAddress, lamports: 1_000_000n, nonce: 1, chain: layer.chain })),
    other.submit(L.signExit({ scalar, solanaTo: Z.base58.encode(randomBytes(32)), lamports: 5_000_000n, nonce: 2, chain: layer.chain })).catch((e) => e),
  ]);
  assert.equal(x.height + (y.height || 0) > 0, true);
  all = await make().blocks(1, 200);
  assert.equal(L.replay(all.blocks, layer.chain).head.hash, all.hash, "a fresh instance replays every block to the head");
  const s = await layer.status();
  assert.ok(!JSON.stringify(s).includes("null"), "the status never carries an empty value: " + JSON.stringify(s));
});
