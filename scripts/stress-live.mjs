// Pushes on the published API from outside: bad input, wrong methods, bursts, a minute of steady reading.
// Reads only: nothing is signed and nothing is sent to Solana.   node scripts/stress-live.mjs https://the-site
const site = (process.argv[2] || "").replace(/\/+$/, "");
if (!site) { console.error("Give the address: node scripts/stress-live.mjs https://the-site"); process.exit(1); }
let failed = 0, done = 0;
const check = (ok, text) => { done++; if (!ok) { failed++; console.log("FAIL " + text); } };
const ask = async (path, init) => { const t = Date.now(); const r = await fetch(site + path, init); const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch {} return { status: r.status, j, text, ms: Date.now() - t, headers: r.headers }; };
const post = (path, body, type = "application/json") => ask(path, { method: "POST", headers: { "content-type": type }, body });
const isError = (x, status) => x.status === status && x.j && typeof x.j.error?.code === "string" && typeof x.j.error?.message === "string";

// 1. every refusal is JSON with a code, never a crash page
const bad = [
  ["broken JSON", () => post("/api/rpc", "{"), 400], ["empty body", () => post("/api/rpc", ""), 400], ["a list", () => post("/api/rpc", "[1,2]"), 400],
  ["a number", () => post("/api/rpc", "12"), 400], ["null", () => post("/api/rpc", "null"), 400], ["text body", () => post("/api/rpc", "getSlot", "text/plain"), 400],
  ["no method", () => post("/api/rpc", "{}"), 400], ["method not listed", () => post("/api/rpc", JSON.stringify({ method: "getProgramAccounts", params: [] })), 403],
  ["method requestAirdrop", () => post("/api/rpc", JSON.stringify({ method: "requestAirdrop", params: ["x", 1] })), 403],
  ["params not a list", () => post("/api/rpc", JSON.stringify({ method: "getSlot", params: "x" })), 400],
  ["oversized params", () => post("/api/rpc", JSON.stringify({ method: "getBalance", params: ["x".repeat(7000)] })), 413],
  ["oversized body", () => post("/api/rpc", JSON.stringify({ method: "getSlot", junk: "x".repeat(40000) })), 413],
  ["send: not a transaction", () => post("/api/rpc", JSON.stringify({ method: "sendTransaction", params: ["hello"] })), 400],
  ["send: script", () => post("/api/rpc", JSON.stringify({ method: "sendTransaction", params: ["<script>alert(1)</script>".repeat(5)] })), 400],
  ["simulate: nothing", () => post("/api/rpc", JSON.stringify({ method: "simulateTransaction", params: [] })), 400],
  ["feed: bad cursor", () => ask("/api/feed?before=../../etc/passwd"), 400], ["feed: limit 0", () => ask("/api/feed?limit=0"), 400],
  ["feed: limit huge", () => ask("/api/feed?limit=999999"), 400], ["feed: limit text", () => ask("/api/feed?limit=abc"), 400],
  ["payment: nothing", () => ask("/api/payment"), 400], ["payment: script", () => ask("/api/payment?signature=%3Cscript%3E"), 400],
  ["payment: unknown", () => ask("/api/payment?signature=" + "4".repeat(88)), 404],
  ["address: nothing", () => ask("/api/address"), 400], ["address: junk", () => ask("/api/address?value=%00%ff%3Cimg%3E"), 400], ["address: very long", () => ask("/api/address?value=" + "q".repeat(3000)), 400],
  ["a Solana address is not ours", () => ask("/api/address?value=7vUkugFWjkzvcR4B7cjck1XQ6eqLDPGwouquLgjUpaSK"), 400],
  ["unknown route", () => ask("/api/admin"), 404], ["unknown deep route", () => ask("/api/layer/dev/enter"), 404],
  ["wrong method on health", () => ask("/api/health", { method: "DELETE" }), 405], ["wrong method on rpc", () => ask("/api/rpc"), 405], ["wrong method on feed", () => post("/api/feed", "{}"), 405],
];
for (const [name, run, status] of bad) { const x = await run(); check(isError(x, status), name + ": expected " + status + " with a JSON error, got " + x.status + " " + x.text.slice(0, 90)); check(!/<script>|<img/i.test(x.text), name + ": the answer echoes what was sent"); }
// a path that tries to climb out is stopped (by the host itself, before the API, or by the API) and serves no file
{ const x = await ask("/api/..%2F..%2Fpackage.json"); check((x.status === 400 || x.status === 404) && !x.text.includes('"dependencies"'), "path tricks: got " + x.status); }
console.log("refusals        " + bad.length + " cases");

// 2. the readers answer the same thing every time, in parallel
const burst = await Promise.all(Array.from({ length: 24 }, (_, i) => ask(i % 3 === 0 ? "/api/health" : i % 3 === 1 ? "/api/openapi.json" : "/api/address?value=nope")));
check(burst.every((x) => x.status === 200 || x.status === 400), "burst: every call answered (" + burst.map((x) => x.status).join(",") + ")");
check(burst.every((x) => x.j), "burst: every answer is JSON");
console.log("burst of 24     slowest " + Math.max(...burst.map((x) => x.ms)) + " ms");

// 3. the relay holds under a small crowd, and says "slow down" in JSON when a caller goes too far
const crowd = await Promise.all(Array.from({ length: 30 }, () => post("/api/rpc", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot", params: [{ commitment: "confirmed" }] }))));
const good = crowd.filter((x) => x.status === 200 && Number.isInteger(x.j?.result)).length;
check(crowd.every((x) => x.j), "crowd: every answer is JSON");
check(crowd.every((x) => [200, 429, 502, 504].includes(x.status)), "crowd: only expected statuses (" + [...new Set(crowd.map((x) => x.status))].join(",") + ")");
check(good >= 20, "crowd: at least 20 of 30 relay calls reached Solana (" + good + ")");
console.log("crowd of 30     " + good + " reached Solana, slowest " + Math.max(...crowd.map((x) => x.ms)) + " ms");

// 4. twenty seconds of steady reading
let reads = 0, slots = new Set(), worst = 0;
const until = Date.now() + 20_000;
while (Date.now() < until) {
  const [h, f] = await Promise.all([ask("/api/health"), ask("/api/feed?limit=20")]);
  reads += 2; worst = Math.max(worst, h.ms, f.ms);
  check(h.status === 200 && h.j?.product === "Zcash Classic", "steady: health answered (" + h.status + ")");
  check((f.status === 200 && Array.isArray(f.j?.payments)) || f.status === 429, "steady: feed answered (" + f.status + ")");
  if (Number.isInteger(h.j?.solana?.slot)) slots.add(h.j.solana.slot);
  await new Promise((r) => setTimeout(r, 1500));
}
check(slots.size >= 2, "steady: the Solana slot in health moves (" + slots.size + " different slots)");
console.log("steady reading  " + reads + " reads, " + slots.size + " different slots, slowest " + worst + " ms");

console.log(failed ? "\n" + failed + " of " + done + " checks failed." : "\nAll " + done + " checks passed.");
process.exit(failed ? 1 : 0);
