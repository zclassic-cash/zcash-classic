// The API, with a stand-in for the Solana nodes: what it answers, what it refuses, and what it does when a node is down.
import test from "node:test";
import assert from "node:assert/strict";
import { createApp, NODES } from "../server/app.mjs";
import * as Z from "../core/stealth.mjs";

const SIG = "5".repeat(88);
// A stand-in for two Solana nodes. `down` lists the nodes that fail, `how` says how.
function nodes({ down = [], how = "http", answers = {} } = {}) {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const call = JSON.parse(init.body);
    seen.push({ url, method: call.method });
    if (down.includes(url)) {
      if (how === "throw") throw new Error("socket hang up");
      if (how === "html") return { status: 200, text: async () => "<html>gateway</html>" };
      if (how === "busy") return { status: 429, text: async () => JSON.stringify({ jsonrpc: "2.0", error: { code: 429, message: "Too many requests" } }) };
      return { status: 503, text: async () => "unavailable" };
    }
    const a = answers[call.method];
    const result = typeof a === "function" ? a(call.params) : a;
    return { status: 200, text: async () => JSON.stringify(result && result.__error ? { jsonrpc: "2.0", id: call.id, error: result.__error } : { jsonrpc: "2.0", id: call.id, result: result === undefined ? null : result }) };
  };
  return { fetchImpl, seen };
}
const base = { getSlot: 485000000, getSignaturesForAddress: [], getLatestBlockhash: { value: { blockhash: "x".repeat(44) } } };
const call = (app, method, path, extra = {}) => app({ method, path, query: {}, ip: "1.1.1.1", ...extra });
const body = (r) => JSON.parse(r.body);

test("health says what this is and names a live Solana slot", async () => {
  const n = nodes({ answers: base });
  const app = createApp({ fetchImpl: n.fetchImpl, site: "https://example.org" });
  const r = await call(app, "GET", "/api/health");
  const h = body(r);
  assert.equal(r.status, 200);
  assert.equal(h.product, "Zcash Classic");
  assert.equal(h.solana.slot, 485000000);
  assert.equal(h.custody.serverHoldsUserKeys, false);
  assert.equal(h.custody.serverHoldsOperatorKey, false, "no layer here: the server holds no key at all");
  assert.equal(h.custody.layer, undefined);
  assert.equal(h.smallestPayment.sol, "0.00089088");
  assert.ok(h.routes.includes("/api/payment") && !h.routes.some((x) => x.startsWith("/api/layer")), "no layer route is listed without an operator");
  assert.equal(h.layer, undefined);
  assert.equal(h.docs, "https://example.org/docs");
  // nothing empty and no word a reader would take for a mock-up
  const flat = JSON.stringify(h);
  assert.ok(!/null|placeholder|dry|mock|todo/i.test(flat), flat);
});

test("health still answers when every node is silent", async () => {
  const n = nodes({ down: NODES, how: "throw", answers: base });
  const app = createApp({ fetchImpl: n.fetchImpl, timeoutMs: 50 });
  const r = await call(app, "GET", "/api/health");
  assert.equal(r.status, 200);
  assert.equal(body(r).solana, undefined);
});

test("a node that is down is skipped, and the one that answered is asked first next time", async () => {
  for (const how of ["http", "throw", "html", "busy"]) {
    const n = nodes({ down: [NODES[0]], how, answers: base });
    const app = createApp({ fetchImpl: n.fetchImpl, timeoutMs: 50 });
    let r = await call(app, "POST", "/api/rpc", { body: { method: "getSlot", params: [] } });
    assert.equal(r.status, 200, how);
    assert.equal(body(r).result, 485000000);
    assert.deepEqual(n.seen.map((s) => s.url), [NODES[0], NODES[1]], how);
    r = await call(app, "POST", "/api/rpc", { body: { method: "getSlot", params: [] } });
    assert.equal(n.seen.at(-1).url, NODES[1], "the node that works is preferred");
    assert.equal(n.seen.length, 3);
  }
});

test("when every node is down the relay says so, with the right status", async () => {
  let app = createApp({ fetchImpl: nodes({ down: NODES, how: "busy" }).fetchImpl });
  let r = await call(app, "POST", "/api/rpc", { body: { method: "getSlot", params: [] } });
  assert.equal(r.status, 429); assert.equal(body(r).error.code, "node-busy"); assert.equal(r.headers["retry-after"], "5");
  app = createApp({ fetchImpl: nodes({ down: NODES, how: "http" }).fetchImpl });
  r = await call(app, "POST", "/api/rpc", { body: { method: "getSlot", params: [] } });
  assert.equal(r.status, 502); assert.equal(body(r).error.code, "upstream");
  app = createApp({ fetchImpl: nodes({ down: NODES, how: "throw" }).fetchImpl, timeoutMs: 50 });
  r = await call(app, "POST", "/api/rpc", { body: { method: "getSlot", params: [] } });
  assert.equal(r.status, 504);
});

test("a refusal by Solana itself is passed on as it is, not hidden and not retried", async () => {
  const n = nodes({ answers: { sendTransaction: { __error: { code: -32002, message: "Transaction simulation failed: Blockhash not found" } } } });
  const app = createApp({ fetchImpl: n.fetchImpl });
  const r = await call(app, "POST", "/api/rpc", { body: { id: 7, method: "sendTransaction", params: ["A".repeat(300)] } });
  assert.equal(r.status, 200);
  assert.equal(body(r).error.code, -32002);
  assert.equal(body(r).id, 7);
  assert.equal(n.seen.length, 1);
});

test("the relay refuses what it should", async () => {
  const app = createApp({ fetchImpl: nodes({ answers: base }).fetchImpl });
  const post = (b) => call(app, "POST", "/api/rpc", { body: b });
  assert.equal((await post(null)).status, 400);
  assert.equal((await post(undefined)).status, 400);
  assert.equal((await post([{ method: "getSlot" }])).status, 400);
  assert.equal((await post("getSlot")).status, 400);
  assert.equal((await post({ method: "getProgramAccounts", params: [] })).status, 403);
  assert.equal((await post({ method: 12 })).status, 403);
  assert.equal((await post({})).status, 400);
  assert.equal((await post({ method: "getSlot", params: {} })).status, 400);
  assert.equal((await post({ method: "getBalance", params: ["x".repeat(7000)] })).status, 413);
  for (const bad of [[], [12], ["short"], ["A".repeat(1701)], ["<script>" + "A".repeat(200)], [{ tx: 1 }]]) {
    assert.equal((await post({ method: "sendTransaction", params: bad })).status, 400, JSON.stringify(bad).slice(0, 40));
    assert.equal((await post({ method: "simulateTransaction", params: bad })).status, 400);
  }
  assert.equal((await call(app, "GET", "/api/rpc")).status, 405);
  assert.equal((await call(app, "POST", "/api/health")).status, 405);
  assert.equal((await call(app, "DELETE", "/api/feed")).headers.allow, "GET");
  assert.equal((await call(app, "GET", "/api/nothing")).status, 404);
  assert.equal((await call(app, "GET", "/api/layer/blocks")).status, 404);
  assert.equal(await call(app, "GET", "/index.html"), null, "pages are not the API's business");
});

test("limits: sends are counted apart, and each caller has their own count", async () => {
  let t = 1_000_000;
  const app = createApp({ fetchImpl: nodes({ answers: { ...base, sendTransaction: "sig" } }).fetchImpl, now: () => t });
  const send = (ip) => call(app, "POST", "/api/rpc", { ip, body: { method: "sendTransaction", params: ["A".repeat(300)] } });
  for (let i = 0; i < 20; i++) assert.equal((await send("9.9.9.9")).status, 200);
  const r = await send("9.9.9.9");
  assert.equal(r.status, 429); assert.equal(body(r).error.code, "slow-down"); assert.equal(r.headers["retry-after"], "30");
  assert.equal((await send("8.8.8.8")).status, 200, "another caller is not held back");
  assert.equal((await call(app, "POST", "/api/rpc", { ip: "9.9.9.9", body: { method: "getSlot" } })).status, 200, "reads have their own count");
  // a refused call does not use up the count
  for (let i = 0; i < 200; i++) await call(app, "POST", "/api/rpc", { ip: "7.7.7.7", body: { method: "nope" } });
  assert.equal((await call(app, "POST", "/api/rpc", { ip: "7.7.7.7", body: { method: "getSlot" } })).status, 200);
  t += 61_000;
  assert.equal((await send("9.9.9.9")).status, 200, "a minute later the count is back to zero");
});

test("the feed reads the registry, keeps memos only, and survives a node failure", async () => {
  const pay = await Z.preparePayment(Z.encodeAddress(Z.randomKeys().S, Z.randomKeys().V), "hello");
  const rows = [
    { signature: SIG, slot: 10, blockTime: 1700000000, err: null, memo: "[" + pay.memo.length + "] " + pay.memo },
    { signature: "4".repeat(88), slot: 9, blockTime: 1700000001, err: { InstructionError: [0, "x"] }, memo: "[" + pay.memo.length + "] " + pay.memo },
    { signature: "3".repeat(88), slot: 8, blockTime: null, err: null, memo: "[5] hello" },
    { signature: "2".repeat(88), slot: 7, blockTime: 1, err: null, memo: null },
  ];
  let t = 5_000_000, alive = true;
  const n = nodes({ answers: { getSignaturesForAddress: () => rows } });
  const app = createApp({ fetchImpl: (u, i) => (alive ? n.fetchImpl(u, i) : Promise.reject(new Error("down"))), now: () => t, timeoutMs: 50 });
  let r = await call(app, "GET", "/api/feed", { query: { limit: "4" } });
  let f = body(r);
  assert.equal(r.status, 200);
  assert.equal(f.payments.length, 1, "failed transactions and foreign memos are left out");
  assert.equal(f.payments[0].memo, pay.memo);
  assert.equal(f.read, 4);
  assert.equal(f.next, "2".repeat(88), "a full page gives a cursor");
  assert.equal(r.headers["access-control-allow-origin"], "*");
  // the nodes go silent: the last good answer is served
  alive = false; t += 60_000;
  r = await call(app, "GET", "/api/feed", { query: { limit: "4" } });
  assert.equal(r.status, 200);
  assert.equal(body(r).payments.length, 1);
  // a page never read before cannot be served from memory
  r = await call(app, "GET", "/api/feed", { query: { limit: "3" } });
  assert.equal(r.status, 504);
  for (const q of [{ limit: "0" }, { limit: "1001" }, { limit: "abc" }, { limit: "2.5" }, { before: "nonsense" }, { before: "0".repeat(88) }]) {
    assert.equal((await call(app, "GET", "/api/feed", { query: q })).status, 400, JSON.stringify(q));
  }
});

test("a payment is recognised from its transaction, and anything else is told apart", async () => {
  const keys = Z.randomKeys();
  const pay = await Z.preparePayment(Z.encodeAddress(keys.S, keys.V), "rent");
  const tx = (over = {}) => ({
    slot: 42, blockTime: 1700000000, meta: { err: null, fee: 5000 },
    transaction: { message: {
      accountKeys: [{ pubkey: "Payer1111111111111111111111111111111111111" }, { pubkey: pay.oneTimeAddress }, { pubkey: Z.REGISTRY_ADDRESS }],
      instructions: [
        { programId: "11111111111111111111111111111111", parsed: { type: "transfer", info: { source: "Payer1111111111111111111111111111111111111", destination: pay.oneTimeAddress, lamports: 1500000 } } },
        { programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", program: "spl-memo", parsed: pay.memo },
      ],
    } },
    ...over,
  });
  let current = tx();
  const n = nodes({ answers: { getTransaction: () => current } });
  let t = 1;
  const app = createApp({ fetchImpl: n.fetchImpl, now: () => t });
  const ask = (signature) => call(app, "GET", "/api/payment", { query: { signature } });
  let r = await ask(SIG), p = body(r);
  assert.equal(r.status, 200);
  assert.equal(p.isPayment, true);
  assert.deepEqual(p.everyoneSees, { from: "Payer1111111111111111111111111111111111111", oneTimeAddress: pay.oneTimeAddress, lamports: "1500000", sol: "0.0015" });
  assert.equal(p.memo, pay.memo);
  // the recipient, and only the recipient, can open it
  const mine = await Z.readPayment(p.memo, keys);
  assert.equal(mine.oneTimeAddress, pay.oneTimeAddress);
  assert.equal(mine.note, "rent");
  assert.equal(await Z.readPayment(p.memo, Z.randomKeys()), null);

  t += 40_000; current = tx({ meta: { err: { InstructionError: [0, "Custom"] }, fee: 5000 } });
  p = body(await ask(SIG)); assert.equal(p.isPayment, false); assert.ok(p.why.some((w) => w.includes("failed")));
  t += 40_000; current = tx(); current.transaction.message.accountKeys.pop();
  p = body(await ask(SIG)); assert.equal(p.isPayment, false); assert.ok(p.why.some((w) => w.includes("registry")));
  t += 40_000; current = tx(); current.transaction.message.instructions.pop();
  p = body(await ask(SIG)); assert.equal(p.isPayment, false); assert.ok(p.why.some((w) => w.includes("memo")));
  t += 40_000; current = null;
  r = await ask("6".repeat(88)); assert.equal(r.status, 404); assert.equal(body(r).error.code, "unknown-transaction");
  for (const bad of ["", "abc", "0".repeat(88), "5".repeat(200), "<script>"]) assert.equal((await ask(bad)).status, 400, bad);
});

test("an address or a viewing key is read, and anything else is refused without a crash", async () => {
  const app = createApp({ fetchImpl: nodes().fetchImpl });
  const keys = Z.randomKeys();
  const address = Z.encodeAddress(keys.S, keys.V);
  const ask = (value) => call(app, "GET", "/api/address", { query: { value } });
  let a = body(await ask(address));
  assert.equal(a.kind, "address"); assert.equal(a.valid, true);
  assert.equal(a.spendPublicKey, Z.base58.encode(keys.S)); assert.equal(a.viewPublicKey, Z.base58.encode(keys.V));
  a = body(await ask("  " + address.toUpperCase() + "  "));
  assert.equal(a.valid, true, "case and spaces around do not matter");
  a = body(await ask(Z.encodeViewKey(keys.v, keys.S)));
  assert.equal(a.kind, "viewing key"); assert.equal(a.canSpend, false);
  assert.deepEqual(Object.keys(a).sort(), ["canFindPayments", "canSpend", "kind", "note", "spendPublicKey", "valid"], "the secret half of a viewing key is never echoed");
  const flipped = address.slice(0, -1) + (address.endsWith("q") ? "p" : "q");
  for (const bad of ["", "zcc1", flipped, "hello", "zcc1" + "q".repeat(500), "7vUkugFWjkzvcR4B7cjck1XQ6eqLDPGwouquLgjUpaSK", "<img src=x>", "zccview1qqqq"]) {
    const r = await ask(bad);
    assert.equal(r.status, 400, bad.slice(0, 30));
    assert.equal(body(r).error.code, "bad-address");
    assert.ok(!r.body.includes("<img"), "what was sent is not echoed back");
  }
});

test("OPTIONS, HEAD and the route list", async () => {
  const app = createApp({ fetchImpl: nodes({ answers: base }).fetchImpl, site: "https://example.org" });
  let r = await call(app, "OPTIONS", "/api/rpc");
  assert.equal(r.status, 204); assert.match(r.headers["access-control-allow-methods"], /POST/);
  r = await call(app, "HEAD", "/api/health");
  assert.equal(r.status, 200);
  const api = body(await call(app, "GET", "/api/openapi.json"));
  const health = body(await call(app, "GET", "/api/health"));
  assert.deepEqual(Object.keys(api.paths).sort(), health.routes.slice().sort(), "the route list and the description agree");
  assert.equal(api.servers[0].url, "https://example.org");
});
