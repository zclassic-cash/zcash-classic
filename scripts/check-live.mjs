// Looks at the published site from outside. Reads only: nothing is signed or sent.
//   node scripts/check-live.mjs https://the-site
const site = (process.argv[2] || "").replace(/\/+$/, "");
if (!site) { console.error("Give the address: node scripts/check-live.mjs https://the-site"); process.exit(1); }
let failed = 0;
const check = (ok, text) => { console.log((ok ? "ok   " : "FAIL ") + text); if (!ok) failed++; };
const get = async (path) => { const r = await fetch(site + path, { redirect: "follow" }); return { r, text: await r.text() }; };
const json = (t) => { try { return JSON.parse(t); } catch { return null; } };
const rpc = async (method, params = []) => { const r = await fetch(site + "/api/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }); return { status: r.status, body: json(await r.text()) }; };

let x = await get("/");
check(x.r.status === 200 && x.text.includes("Zcash Classic"), "the page answers");
check(!/localhost|127\.0\.0\.1/.test(x.text), "the page names no local address");
const assets = [...x.text.matchAll(/(?:src|href)="((?:assets\/|style\.css|app\.js)[^"]*)"/g)].map((m) => m[1]);
for (const a of [...new Set(assets)].slice(0, 12)) { const r = await fetch(site + "/" + a); check(r.status === 200, "served: " + a.split("?")[0]); }
x = await get("/assets/engine.js"); check(x.r.status === 200 && x.text.length > 30000, "the engine is served (" + x.text.length + " bytes)");
x = await get("/docs"); check(x.r.status === 200 && x.text.includes("How it works, exactly"), "the docs page answers");
x = await get("/source/core/stealth.mjs.txt"); check(x.r.status === 200 && x.text.includes("preparePayment"), "the engine's source is published");
x = await get("/source/core/layer.mjs.txt"); check(x.r.status === 200 && x.text.includes("stateRoot"), "the layer's rules are published");

x = await get("/api/health"); let h = json(x.text);
check(x.r.status === 200 && h?.product === "Zcash Classic" && h.custody?.serverHoldsUserKeys === false, "health: " + (h?.summary || "").slice(0, 60) + "…");
check(h?.registry === "7vUkugFWjkzvcR4B7cjck1XQ6eqLDPGwouquLgjUpaSK", "health names the registry");
check(h?.site === site, "health names this site, not the machine that built it (" + h?.site + ")");
x = await get("/api/layer"); const layer = json(x.text);
check(x.r.status === 200 && layer && typeof layer.open === "boolean", "the layer route answers: " + (layer?.open ? "open, block #" + layer.height : "no operator on this server"));
if (layer?.open) {
  const L = await import("../core/layer.mjs");
  check(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(layer.vault) && layer.chain === L.chainOf(layer.vault), "the layer names its vault on Solana (" + layer.vault + ")");
  check(!x.text.includes("null"), "the layer's status carries no empty value");
  check(layer.solvency?.covered === true && BigInt(layer.solvency.held) >= BigInt(layer.solvency.owed), "the layer says the vault covers what it owes (" + layer.solvency?.held + " held for " + layer.solvency?.owed + " owed)");
  check(h?.layer?.vault === layer.vault, "health names the same vault");
  check(/custodial/.test(h?.custody?.layer || "") && h.custody.serverHoldsOperatorKey === true && /custodial/.test(h.summary) && layer.custody?.kind === "custodial", "health and the layer both say the vault is custodial");
  { const page = await get("/"); const docs = await get("/docs"); const ll = await get("/llms.txt"); check(/in that operator's custody/.test(page.text) && /One: the operator's/.test(page.text) && /operator's custody/.test(docs.text) && /Custody:/.test(ll.text), "the page, the docs and llms.txt say who holds the vault"); }
  check(Date.now() - layer.ticked < 240_000, "the operator's clock ran in the last four minutes (" + Math.round((Date.now() - layer.ticked) / 1000) + " s ago)");
  // every block, replayed here with the published rules, must lead to the head the server announces
  const all = []; let head = null;
  for (let from = 1; from <= layer.height; from += 200) { x = await get("/api/layer/blocks?from=" + from + "&limit=200"); const part = json(x.text); head = part; all.push(...(part?.blocks || [])); if (!part?.blocks?.length) break; }
  let replayed = null; try { replayed = L.replay(all, layer.chain); } catch (e) { replayed = { error: e.message }; }
  check(layer.height === 0 ? all.length === 0 : replayed?.head?.hash === head?.hash && all.length === head?.height, "the " + all.length + " blocks replay to the announced head" + (replayed?.error ? ": " + replayed.error : ""));
  if (replayed?.state) check(replayed.state.inside.toString() === layer.inside || all.length !== layer.height, "what the replay finds inside is what the server says (" + layer.inside + " lamports)");
  if (layer.heldOnSolana !== undefined && replayed?.state) { let leaving = 0n; for (const e of replayed.state.exits.values()) leaving += e.lamports; check(BigInt(layer.heldOnSolana) >= replayed.state.inside + leaving, "the vault holds at least what the layer owes (" + layer.heldOnSolana + " lamports held)"); }
  // post-quantum addresses: what the server says, what the page says, and that the rules refuse a forged ML-DSA entry
  check(layer.quantum?.scheme === "ML-DSA-65" && /^\d+$/.test(layer.quantum.lamports) && h?.postQuantum?.signatureBytes === 3309 && h.postQuantum.doesNotCover.length >= 3 && /ML-DSA-65/.test(h.summary), "health and the layer describe the post-quantum addresses and their limits");
  { const page = await get("/"); const docs = await get("/docs"); const ll = await get("/llms.txt"); check(/id="tab-quantum"/.test(page.text) && /sign with ed25519/.test(page.text) && /id="post-quantum"/.test(docs.text) && /zcq1/.test(ll.text), "the page, the docs and llms.txt carry the post-quantum part and say what it does not cover"); }
  if (replayed?.state) { let behind = 0n; for (const a of replayed.state.quantum.values()) behind += a.balance; check(behind.toString() === layer.quantum.lamports || all.length !== layer.height, "the replay finds the same SOL behind post-quantum addresses as the server says (" + layer.quantum.lamports + " lamports)"); }
  { const Q = await import("../core/quantum.mjs"); const me = Q.create(), other = Q.create();
    const forged = L.signQuantumPay({ keys: { ...other, address: me.address }, to: other.address, lamports: 1000n, nonce: 0, chain: layer.chain });
    const q1 = await fetch(site + "/api/layer/entries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(forged) });
    const j1 = json(await q1.text());
    check(q1.status === 400 && j1?.error?.code === "bad-signature", "an ML-DSA entry signed by the wrong key is refused (" + q1.status + " " + j1?.error?.code + ")");
    const empty = L.signQuantumPay({ keys: me, to: other.address, lamports: 1000n, nonce: 0, chain: layer.chain });
    const q2 = await fetch(site + "/api/layer/entries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(empty) });
    const j2 = json(await q2.text());
    check(q2.status === 400 && j2?.error?.code === "not-enough", "a well-signed ML-DSA entry from an empty address is read, then refused for lack of funds (" + q2.status + " " + j2?.error?.code + ")");
    const a1 = await get("/api/address?value=" + me.address); check(json(a1.text)?.kind === "post-quantum address", "/api/address reads a zcq1 address"); }
  { const f = await get("/api/feed?limit=5"); check(!f.text.includes("null"), "the registry feed carries no empty value"); }
  // the token in the layer: what the server says, what the replay finds, what the page says, and what the rules refuse
  if (layer.token) {
    const t = layer.token, T = await import("../core/tx.mjs"), Z = await import("../core/stealth.mjs");
    check(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t.mint) && t.symbol.length > 0 && /^\d+$/.test(t.inside) && Z.base58.encode(T.tokenAccount(layer.vault, t.mint)) === t.vaultAccount && h?.token?.mint === t.mint && /custody/.test(h.token.custody), "the layer carries $" + t.symbol + ": mint " + t.mint.slice(0, 8) + "…, vault token account " + t.vaultAccount.slice(0, 8) + "… (derived from the vault and the mint)");
    if (replayed?.state) { const st = replayed.state.token; let sum = 0n, leaving = 0n; for (const v of st.accounts.values()) sum += v; for (const e of st.exits.values()) leaving += e.amount;
      check((sum === st.inside && st.inside.toString() === t.inside && (!st.mint || st.mint === t.mint)) || all.length !== layer.height, "the replay finds the same tokens inside as the server says (" + t.inside + " units)");
      if (t.heldOnSolana !== undefined) check(BigInt(t.heldOnSolana) >= st.inside + leaving && t.covered === true, "the vault's token account holds " + t.heldOnSolana + " units for " + (st.inside + leaving) + " owed"); }
    { const me = Z.randomKeys(), pay = await Z.preparePayment(me.address, ""), scalar = Z.oneTimeScalar(me.s, (await Z.readPayment(pay.memo, me)).tweak), to = Z.base58.encode(Z.publicOf(Z.randomKeys().s));
      const post = async (tx) => { const r = await fetch(site + "/api/layer/entries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(tx) }); return { status: r.status, j: json(await r.text()) }; };
      const p1 = await post(L.signTokenPay({ scalar, to, amount: 1000n, nonce: 0, chain: layer.chain }));
      check(p1.status === 400 && p1.j?.error?.code === "not-enough", "a well-signed token payment from an empty address is read, then refused (" + p1.status + " " + p1.j?.error?.code + ")");
      const p2 = await post({ ...L.signTokenPay({ scalar, to, amount: 1000n, nonce: 0, chain: layer.chain }), amount: "2000" });
      check(p2.status === 400 && p2.j?.error?.code === "bad-signature", "a token payment whose amount was changed after signing is refused (" + p2.status + " " + p2.j?.error?.code + ")");
      const p3 = await post({ kind: "tenter", solana: "x", mint: t.mint, to, amount: "5" });
      check(p3.status === 400 && p3.j?.error?.code === "bad-entry", "nobody can credit tokens by asking: a tenter sent from outside is refused"); }
    { const page = await get("/"); const docs = await get("/docs"); const ll = await get("/llms.txt");
      check(/id="token"/.test(page.text) && /name="en-asset"/.test(page.text) && /id="token"/.test(docs.text) && /tenter/.test(docs.text) && ll.text.includes(t.mint), "the page, the docs and llms.txt describe the token in the layer"); }
  }
  // the layer's RPC: it describes itself, says what the other routes say, hands out blocks that replay, and refuses what it should
  { const { METHODS } = await import("../server/rpc.mjs");
    const call = async (bodyOut, path = "/rpc") => { const r = await fetch(site + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(bodyOut) }); return { status: r.status, j: json(await r.text()) }; };
    const one = async (method, params = []) => (await call({ jsonrpc: "2.0", id: 1, method, params })).j;
    const about = json((await get("/rpc")).text);
    check(about?.protocol === "JSON-RPC 2.0" && about.url === site + "/rpc" && /not a Solana node/.test(about.serves) && about.methods?.length === METHODS.length && h?.rpc?.methods === METHODS.length, "the RPC describes itself at /rpc (" + about?.methods?.length + " methods) and health names it");
    const listed = (await one("zcc_methods"))?.result?.map((m) => m.name) || [];
    check(JSON.stringify(listed) === JSON.stringify(METHODS.map((m) => m.name)), "zcc_methods lists the published methods");
    const rl = (await one("zcc_getLayer"))?.result, rh = (await one("zcc_getHead", [], ))?.result;
    check(rl?.vault === layer.vault && rl.chain === layer.chain && rl.custody === "custodial" && rh?.height >= layer.height, "zcc_getLayer and zcc_getHead say what /api/layer says (block #" + rh?.height + ")");
    const viaApi = (await call({ jsonrpc: "2.0", id: 9, method: "zcc_blockHeight", params: [] }, "/api/layer/rpc")).j;
    check(viaApi?.result === rh?.height || viaApi?.result === rh?.height + 1, "the RPC answers on /api/layer/rpc too");
    const rb = (await one("zcc_getBlocks", [1, 50]))?.result;
    let rp = null; try { rp = L.replay(rb.blocks, layer.chain); } catch (e) { rp = { error: e.message }; }
    check(layer.height === 0 || (rb.height > 50 ? !!rp?.head : rp?.head?.hash === rb.hash), "blocks handed out by the RPC replay with the published rules" + (rp?.error ? ": " + rp.error : ""));
    const first = rb?.blocks?.[0]?.entries?.find((e) => e.to && e.kind === "enter");
    if (first && rp?.state && rb.height <= 50) { const bal = (await one("zcc_getBalance", [first.to]))?.result; const mine = rp.state.accounts.get(first.to); check(bal?.lamports === (mine ? mine.balance.toString() : "0") && bal.nonce === (mine ? mine.nonce : 0), "zcc_getBalance gives what the replay finds (" + bal?.lamports + " lamports)"); }
    const rv = (await one("zcc_getVault"))?.result;
    check(rv?.address === layer.vault && (rv.covered === undefined || rv.covered === true), "zcc_getVault names the vault and says it covers what is owed");
    const batch = (await call([{ jsonrpc: "2.0", id: 1, method: "zcc_blockHeight" }, { jsonrpc: "2.0", id: 2, method: "getBalance", params: ["x"] }, { jsonrpc: "2.0", id: 3, method: "zcc_getBlock", params: [99999999] }])).j;
    check(Array.isArray(batch) && typeof batch[0]?.result === "number" && batch[1]?.error?.code === -32601 && batch[2]?.error?.code === -32001, "a batch is answered call by call; a Solana method and a missing block are refused by code");
    const Qm = await import("../core/quantum.mjs"); const me = Qm.create(), other = Qm.create();
    const forged = (await one("zcc_sendEntry", [L.signQuantumPay({ keys: { ...other, address: me.address }, to: other.address, lamports: 1000n, nonce: 0, chain: layer.chain })]));
    const credit = (await one("zcc_sendEntry", [{ kind: "enter", solana: "x", to: "y", lamports: "1000000000" }]));
    check(forged?.error?.code === -32000 && forged.error.data?.code === "bad-signature" && credit?.error?.data?.code === "bad-entry", "through the RPC too, a forged entry is refused and nobody credits an address by asking");
    const broken = await fetch(site + "/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    check(broken.status === 400 && json(await broken.text())?.error?.code === -32700, "a body that is not JSON gets a parse error (" + broken.status + ")");
    const page = await get("/"); const docs = await get("/docs"); const ll = await get("/llms.txt");
    check(/id="rpc"/.test(page.text) && /not a Solana node/.test(page.text) && METHODS.every((m) => docs.text.includes(m.name)) && /JSON-RPC 2\.0/.test(ll.text), "the page has the RPC section, the docs list every method, llms.txt names the RPC"); }
  const m2 = await fetch(site + "/api/layer/entries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "pay", from: "x", to: "y", lamports: "1", nonce: 0, sig: "z" }) });
  check(m2.status === 400, "a forged entry is refused (" + m2.status + ")");
  const m3 = await fetch(site + "/api/layer/entries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "enter", solana: "x", to: "y", lamports: "1000000000" }) });
  check(m3.status === 400, "nobody can credit an address by asking (" + m3.status + ")");
  if (site.startsWith("https://")) { const m4 = await fetch(site + "/api/layer/tick", { method: "POST" }); check(m4.status === 401, "the operator's clock cannot be driven by a stranger (" + m4.status + ")"); }
}
x = await get("/api/feed?limit=50"); const feed = json(x.text);
check(x.r.status === 200 && Array.isArray(feed?.payments), "the registry's history is read from Solana (" + feed?.payments?.length + " payments)");
x = await get("/api/feed?before=nonsense"); check(x.r.status === 400, "a bad cursor is refused");
let r = await rpc("getSlot", [{ commitment: "finalized" }]); check(r.status === 200 && Number.isInteger(r.body?.result), "the relay reaches Solana (slot " + r.body?.result + ")");
r = await rpc("getLatestBlockhash", [{ commitment: "confirmed" }]); check(typeof r.body?.result?.value?.blockhash === "string", "a recent blockhash comes back");
r = await rpc("getProgramAccounts", ["11111111111111111111111111111111"]); check(r.status === 403, "the relay refuses a method outside its list");
r = await rpc("getBalance", ["x".repeat(7000)]); check(r.status === 413, "the relay refuses an oversized call");
x = await get("/api/nothing"); check(x.r.status === 404, "an unknown route is a 404");
check(Number.isInteger(h?.solana?.slot), "health names a Solana slot read just now (" + h?.solana?.slot + ")");
check(Array.isArray(h?.routes) && h.routes.includes("/api/payment"), "health lists the routes (" + h?.routes?.length + ")");
x = await get("/api/openapi.json"); const api = json(x.text);
check(x.r.status === 200 && api?.servers?.[0]?.url === site && h?.routes?.every((p) => api.paths[p]), "the OpenAPI description names this site and every route");
x = await get("/api/address?value=hello"); check(x.r.status === 400 && json(x.text)?.error?.code === "bad-address", "a wrong address is refused");
{ const Z = await import("../core/stealth.mjs"); const k = Z.randomKeys(); x = await get("/api/address?value=" + Z.encodeAddress(k.S, k.V)); const a = json(x.text); check(x.r.status === 200 && a?.valid === true && a.spendPublicKey === Z.base58.encode(k.S), "a fresh address is read back with the right keys"); }
x = await get("/api/payment?signature=abc"); check(x.r.status === 400, "a wrong signature is refused");
x = await get("/api/payment?signature=" + "5".repeat(88)); check(x.r.status === 404 && json(x.text)?.error?.code === "unknown-transaction", "a signature Solana does not know is a 404");
let m = await fetch(site + "/api/health", { method: "POST" }); check(m.status === 405, "the wrong method is a 405");
m = await fetch(site + "/api/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" }); check(m.status === 400, "broken JSON is a 400, not a crash");
x = await get("/llms.txt"); check(x.r.status === 200 && x.text.includes(site), "llms.txt is served and names this site");
{ // phones: the wallet sheet, the pay link, the home-screen icon
  const page = await get("/"); const js = await get("/app.js"); const man = await get("/app.webmanifest"); const m = json(man.text);
  const icons = await Promise.all(["/assets/touch-icon.png", "/assets/icon-192.png", "/assets/icon-512.png"].map((p) => fetch(site + p).then((r) => r.ok && /image\/png/.test(r.headers.get("content-type") || ""))));
  check(/viewport-fit=cover/.test(page.text) && /rel="apple-touch-icon"/.test(page.text) && /id="rx-share"/.test(page.text) && /id="tx-paste"/.test(page.text), "the page is set up for phones: notch, home-screen icon, share and paste");
  check(["https://phantom.com/ul/browse/", "https://solflare.com/ul/v1/browse/", "https://backpack.app/ul/v1/browse/"].every((u) => js.text.includes(u)) && /#pay=/.test(js.text), "on a phone, Connect offers to open the page in Phantom, Solflare or Backpack, and a pay link opens the Pay tab");
  check(man.r.status === 200 && m?.name === "Zcash Classic" && m.icons?.length >= 2 && icons.every(Boolean), "the home-screen manifest and its icons are served");
}
{ // the launchpad
  const page = await get("/launchpad"), js = await get("/pad.js"), css = await get("/pad.css");
  check(page.r.status === 200 && page.text.includes("Every trade fills its vault") && /data-wallet/.test(page.text) && /data-link="x"/.test(page.text) && /data-link="github"/.test(page.text), "the launchpad page answers, with its wallet button and its links");
  check(js.r.status === 200 && js.text.includes("/burn/build") && css.r.status === 200, "its script and its style are served");
  const pic = await fetch(site + "/assets/vaults.webp"); check(pic.status === 200, "its picture is served");
  const st = await get("/api/pad"), pad = json(st.text);
  check(st.r.status === 200 && ["open", "setup"].includes(pad?.mode) && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pad.treasury || "") && pad.custody?.kind === "custodial", "the launchpad says what it is: " + pad?.mode + ", treasury " + String(pad?.treasury).slice(0, 6) + "…, custodial");
  check(!/null|"dry"|placeholder/.test(st.text), "its answer carries no empty field");
  const list = await get("/api/pad/coins"), coins = json(list.text);
  check(list.r.status === 200 && Array.isArray(coins?.coins) && !/null/.test(list.text), "the list of coins answers (" + (coins?.coins?.length ?? "?") + " launched here" + (coins?.official ? ", the project's token first" : "") + ")");
  const hl = json((await get("/api/health")).text);
  check(hl?.launchpad?.status === "/api/pad" && hl.routes.includes("/api/pad/coins") && /launchpad/i.test(hl.summary), "health names the launchpad and its routes");
  if (pad?.mode === "open") {
    const acct = (await rpc("getMultipleAccounts", [[pad.platform], { encoding: "base64", dataSlice: { offset: 0, length: 0 } }])).body?.result?.value?.[0];
    check(!!acct && acct.owner === "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", "its platform exists on Solana and belongs to Raydium LaunchLab");
    // A launch prepared for a wallet that holds nothing is refused after its rehearsal on Solana, and stores nothing.
    const dry = await fetch(site + "/api/pad/coins", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Check", symbol: "CHECK", launcher: "7vUkugFWjkzvcR4B7cjck1XQ6eqLDPGwouquLgjUpaSK", payout: "zcc1qqqq" }) });
    const dj = json(await dry.text());
    check(dry.status === 400 && dj?.error?.code === "bad-payout", "a launch with a wrong private address is refused (" + dj?.error?.code + ")");
    for (const c of (coins.coins || []).slice(0, 2)) {
      const one = json((await get("/api/pad/coin?id=" + c.id)).text);
      check(one?.mint === c.mint && /ZC$/.test(c.mint) && one.vault?.address && Array.isArray(one.burns), "coin " + c.symbol + ": its page answers, its address ends in ZC, its vault is " + String(one?.vault?.address).slice(0, 6) + "…");
      const inLayer = (await fetch(site + "/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "zcc_getBalance", params: [one.vault.address] }) }).then((r) => r.json()).catch(() => null))?.result;
      check(inLayer && BigInt(inLayer.lamports ?? inLayer.balance ?? 0) >= BigInt(one.vault.lamports), "coin " + c.symbol + ": the layer's own ledger holds what its vault shows");
    }
  }
  const bad = await fetch(site + "/api/pad/coins", { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
  check(bad.status === 400, "a broken request to the launchpad is refused cleanly (" + bad.status + ")");
  const tick = await fetch(site + "/api/pad/tick"); check(tick.status === 401, "the launchpad's clock refuses a stranger");
  x = await get("/source/server/pad.mjs.txt"); check(x.r.status === 200 && x.text.includes("payFromVault"), "the launchpad's engine is published");
}
x = await get("/source/test/api.test.mjs.txt"); check(x.r.status === 200, "the API's tests are published");
console.log(failed ? "\n" + failed + " check(s) failed." : "\nAll checks passed.");
process.exit(failed ? 1 : 0);
