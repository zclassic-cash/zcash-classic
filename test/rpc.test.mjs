import test from "node:test";
import assert from "node:assert/strict";
import * as Z from "../core/stealth.mjs";
import * as L from "../core/layer.mjs";
import * as Q from "../core/quantum.mjs";
import { createLayer, operatorKeys, memoryStore, fakeSolana } from "../server/layer.mjs";
import { createApp } from "../server/app.mjs";
import { METHODS } from "../server/rpc.mjs";

const SOL = 1_000_000_000n;
function setup() {
  let clock = 1_800_000_000_000;
  const solana = fakeSolana();
  const layer = createLayer({ store: memoryStore(), solana, keys: operatorKeys(new Uint8Array(32).fill(7)), mode: "dev", now: () => (clock += 1000) });
  const app = createApp({ layer, site: "https://example.test", now: () => clock, fetchImpl: async () => { throw new Error("no network in tests"); } });
  let n = 0;
  const call = async (method, params = [], path = "/rpc") => JSON.parse((await app({ method: "POST", path, body: { jsonrpc: "2.0", id: ++n, method, params }, ip: "t" })).body);
  return { layer, solana, app, call };
}

test("the RPC describes itself, on both of its addresses", async () => {
  const { app, call } = setup();
  const about = JSON.parse((await app({ method: "GET", path: "/rpc" })).body);
  assert.equal(about.protocol, "JSON-RPC 2.0");
  assert.equal(about.url, "https://example.test/rpc");
  assert.match(about.serves, /not a Solana node/);
  assert.equal(about.methods.length, METHODS.length);
  assert.equal(JSON.stringify(about).includes("null"), false, "no empty value");
  const listed = (await call("zcc_methods")).result.map((m) => m.name);
  assert.deepEqual(listed, METHODS.map((m) => m.name));
  assert.equal((await call("zcc_methods", [], "/api/layer/rpc")).result.length, METHODS.length);
  const health = JSON.parse((await app({ method: "GET", path: "/api/health" })).body);
  assert.equal(health.rpc.methods, METHODS.length);
  assert.ok(health.routes.includes("/api/layer/rpc"));
  // every method in the list answers, and none of the answers is an unknown-method error
  for (const m of METHODS) assert.notEqual((await call(m.name)).error?.code, -32601, m.name);
});

test("the RPC reads the ledger as the blocks say it is, and takes signed entries", async () => {
  const { layer, solana, call } = setup();
  assert.equal((await call("zcc_blockHeight")).result, 0);
  assert.equal((await call("zcc_getBlock", ["latest"])).error.code, -32001);
  assert.equal((await call("zcc_getAnchor")).error.code, -32004);

  const keys = Z.randomKeys(), p = await Z.preparePayment(keys.address, "in");
  solana.enter(layer.vault, p.oneTimeAddress, 2n * SOL, p.memo);
  await layer.tick();
  const hit = await Z.readPayment(p.memo, keys), scalar = Z.oneTimeScalar(keys.s, hit.tweak);

  assert.equal((await call("zcc_blockHeight")).result, 1);
  const head = (await call("zcc_getHead")).result, block = (await call("zcc_getBlock", [1])).result;
  assert.equal(block.hash, head.hash);
  assert.equal((await call("zcc_getBlock")).result.hash, head.hash, "latest is the default");
  assert.equal((await call("zcc_chainId")).result, layer.chain);
  const about = (await call("zcc_getLayer")).result;
  assert.equal(about.insideLamports, (2n * SOL).toString());
  assert.equal(about.custody, "custodial");
  assert.equal((await call("zcc_getAnchor")).result.hash, head.hash);

  let bal = (await call("zcc_getBalance", [p.oneTimeAddress])).result;
  assert.deepEqual([bal.kind, bal.lamports, bal.sol, bal.nonce, bal.atBlock], ["one-time", (2n * SOL).toString(), "2", 0, 1]);
  assert.equal((await call("zcc_getBalance", [Z.base58.encode(Z.publicOf(Z.randomKeys().s))])).result.lamports, "0", "an address nobody paid holds nothing");
  assert.equal((await call("zcc_getBalance", [keys.address])).error.code, -32602, "a private address has no readable balance");
  assert.equal((await call("zcc_getBalance", ["hello"])).error.code, -32602);
  assert.equal((await call("zcc_getBalance")).error.code, -32602);

  // a signed entry goes through the RPC like through the plain route
  const friend = Z.randomKeys(), to = await Z.preparePayment(friend.address);
  const pay = L.signPay({ scalar, to: to.oneTimeAddress, lamports: SOL / 2n, nonce: (await call("zcc_getNonce", [p.oneTimeAddress])).result, hint: to.memo, chain: layer.chain });
  const sent = (await call("zcc_sendEntry", [pay])).result;
  assert.equal(sent.height, 2);
  assert.equal((await call("zcc_getBalance", [to.oneTimeAddress])).result.lamports, (SOL / 2n).toString());
  assert.equal((await call("zcc_getNonce", [p.oneTimeAddress])).result, 1);
  const again = await call("zcc_sendEntry", [pay]);
  assert.deepEqual([again.error.code, again.error.data.code], [-32000, "bad-nonce"]);
  assert.equal((await call("zcc_sendEntry", [{ kind: "enter", solana: "x", to: p.oneTimeAddress, lamports: "5" }])).error.data.code, "bad-entry", "nobody credits an address by asking");
  assert.equal((await call("zcc_sendEntry", ["text"])).error.code, -32602);

  // post-quantum addresses and exits show up too
  const q = Q.create();
  await call("zcc_sendEntry", [L.signLock({ scalar, to: q.address, lamports: SOL, nonce: 1, chain: layer.chain })]);
  bal = (await call("zcc_getBalance", [q.address])).result;
  assert.deepEqual([bal.kind, bal.lamports], ["post-quantum", SOL.toString()]);
  assert.deepEqual((({ scheme, addresses, lamports, signatureBytes }) => [scheme, addresses, lamports, signatureBytes])((await call("zcc_getQuantum")).result), ["ML-DSA-65", 1, SOL.toString(), 3309]);
  const home = Z.base58.encode(Z.publicOf(Z.randomKeys().s));
  const exit = (await call("zcc_sendEntry", [L.signQuantumExit({ keys: q, solanaTo: home, lamports: SOL, nonce: 0, chain: layer.chain })])).result;
  assert.deepEqual((await call("zcc_getExits")).result, [{ id: exit.id, to: home, lamports: SOL.toString() }]);
  assert.equal((await call("zcc_getVault")).result.pendingExits, 1);
  await layer.tick(); await layer.tick();
  assert.deepEqual((await call("zcc_getExits")).result, []);

  // the blocks the RPC hands out replay to the head it announces
  const all = (await call("zcc_getBlocks", [1, 50])).result;
  assert.equal(L.replay(all.blocks, layer.chain).head.hash, all.hash);
  assert.equal((await call("zcc_getBlocks", [1, 51])).error.code, -32602);
  assert.equal((await call("zcc_getBlocks", [0])).error.code, -32602);
  assert.equal((await call("zcc_getBlock", [99])).error.code, -32001);
  assert.equal((await call("zcc_getBlock", ["x"])).error.code, -32602);

  const est = (await call("zcc_estimateExit", ["1000000"])).result;
  assert.deepEqual([est.networkFeeLamports, est.paidOnSolanaLamports, est.protocolFeeLamports], ["5000", "995000", "0"]);
  assert.equal((await call("zcc_estimateExit", [10])).error.code, -32602);
  assert.equal((await call("zcc_readAddress", [keys.address])).result.kind, "address");
  assert.equal((await call("zcc_readAddress", [q.address])).result.kind, "post-quantum address");
  assert.equal((await call("zcc_readAddress", ["nope"])).error.code, -32602);
  assert.equal((await call("zcc_getPayment", ["short"])).error.code, -32602);
});

test("the RPC refuses what is not a JSON-RPC call, and keeps batches and callers within bounds", async () => {
  const { app } = setup();
  const post = async (body, ip = "x") => { const r = await app({ method: "POST", path: "/rpc", body, ip }); return { status: r.status, json: JSON.parse(r.body), headers: r.headers }; };
  let r = await post(null);
  assert.deepEqual([r.status, r.json.error.code, r.json.id], [400, -32700, null]);
  r = await post({ hello: 1 });
  assert.deepEqual([r.status, r.json.error.code], [200, -32600]);
  r = await post({ jsonrpc: "2.0", id: "a", method: "getBalance" });
  assert.deepEqual([r.json.error.code, r.json.id], [-32601, "a"], "it is not a Solana node");
  r = await post({ jsonrpc: "2.0", id: 1, method: "zcc_getHead", params: {} });
  assert.equal(r.json.error.code, -32602);
  r = await post([]);
  assert.deepEqual([r.status, r.json.error.code], [400, -32600]);
  r = await post(Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "zcc_blockHeight" })));
  assert.equal(r.status, 400);
  r = await post([{ jsonrpc: "2.0", id: 1, method: "zcc_blockHeight" }, { jsonrpc: "2.0", id: 2, method: "nope" }, 7]);
  assert.deepEqual(r.json.map((x) => (x.error ? x.error.code : x.result)), [0, -32601, -32600]);
  assert.equal(r.headers["access-control-allow-origin"], "*");
  // one caller, one minute: 120 reads, then it is told to slow down; another caller is not affected
  let last;
  for (let i = 0; i < 121; i++) last = await post({ jsonrpc: "2.0", id: i, method: "zcc_blockHeight" }, "busy");
  assert.deepEqual([last.status, last.json.error.code, last.headers["retry-after"]], [429, -32005, "30"]);
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "zcc_blockHeight" }, "calm")).status, 200);
  assert.equal((await app({ method: "PUT", path: "/rpc", ip: "x" })).status, 405);

  // without a layer there is no RPC
  const bare = createApp({ fetchImpl: async () => { throw new Error("no network"); } });
  assert.equal(await bare({ method: "POST", path: "/rpc", body: {} }), null);
  assert.equal((await bare({ method: "POST", path: "/api/layer/rpc", body: {} })).status, 404);
});
