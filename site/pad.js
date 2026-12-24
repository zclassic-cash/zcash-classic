// The launchpad page. It reads the launchpad's routes, and asks the visitor's wallet to sign what the visitor decides:
// a launch, a trade, a burn. Keys of the private address are made in this page from one wallet signature and never leave it.
import { Z, T } from "./assets/engine.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const te = new TextEncoder();
const short = (a, n = 4) => (a.length > 2 * n + 3 ? a.slice(0, n) + "…" + a.slice(-n) : a);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const scan = (kind, id) => "https://solscan.io/" + kind + "/" + id;
const out = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${text}</a>`;
const say = (el, html, kind = "") => { el.innerHTML = html; el.className = "msg" + (kind ? " " + kind : ""); };
const b64 = (bytes) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const state = { wallets: [], wallet: null, account: null, keys: null, pad: null, coin: null, holding: null, timer: 0, view: "" };

/* ── numbers ── */
const trim = (n, digits) => Number(n).toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: 0 });
function sol(lamports) {
  const v = Number(lamports) / 1e9;
  return (v === 0 ? "0" : v >= 100 ? trim(v, 1) : v >= 1 ? trim(v, 3) : v >= 0.001 ? trim(v, 5) : trim(v, 9)) + " SOL";
}
const coins = (units, decimals = 6) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(Number(units) / 10 ** decimals);
const capOf = (c) => (c.marketCap >= 100 ? trim(c.marketCap, 0) : trim(c.marketCap, 2)) + " SOL";
const when = (ms) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/* ── the launchpad's routes ── */
async function api(path, body) {
  let r, j = null;
  try { r = await fetch("/api/pad" + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" }); j = await r.json(); }
  catch { throw new Error("The launchpad did not answer. Check your connection and try again."); }
  if (!r.ok || j.error) throw Object.assign(new Error(j.error?.message || "The launchpad refused this."), { code: j.error?.code, extra: j.error });
  return j;
}
function explain(e) {
  const m = String(e?.message || e);
  if (/reject|denied|declin|cancel/i.test(m)) return "You declined in your wallet. Nothing was sent.";
  return m;
}

/* ── wallets (Wallet Standard) ── */
function register(...list) {
  for (const w of list) {
    if (!w?.features?.["standard:connect"] || !(w.chains || []).some((c) => String(c).startsWith("solana:"))) continue;
    if (!state.wallets.some((x) => x.name === w.name)) state.wallets.push(w);
  }
  return () => {};
}
const standard = Object.freeze({ register });
window.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(standard); } catch {} });
try { const ready = new Event("wallet-standard:app-ready"); Object.defineProperty(ready, "detail", { value: standard }); window.dispatchEvent(ready); } catch {}

// Phones: their browsers carry no wallet extension, so the page offers to reopen itself inside a wallet app.
const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const HOME = location.origin + "/";
const WALLET_APPS = [["phantom", "Phantom", "https://phantom.com/ul/browse/"], ["solflare", "Solflare", "https://solflare.com/ul/v1/browse/"], ["backpack", "Backpack", "https://backpack.app/ul/v1/browse/"]];
const inApp = (base, page) => base + encodeURIComponent(page) + "?ref=" + encodeURIComponent(HOME);

function paintWallet() {
  for (const b of $$("[data-wallet]")) {
    b.textContent = state.account ? short(state.account.address) : matchMedia("(max-width:520px)").matches ? "Connect" : "Connect wallet";
    b.classList.toggle("on", !!state.account);
    b.title = state.account ? "Connected with " + state.wallet.name + ". Click to disconnect." : "";
  }
}
function pickWallet() {
  const dlg = $("#pick"), box = $("#pick-list");
  return new Promise((resolve) => {
    box.innerHTML = "";
    const none = !state.wallets.length;
    $("#pick-h").textContent = none && PHONE ? "Open in your wallet" : "Connect a wallet";
    if (none && PHONE) {
      const page = location.href;
      box.innerHTML = "<p>A phone's browser has no wallet extension. Open this page inside your wallet app and connect there.</p>"
        + WALLET_APPS.map(([id, name, base]) => `<a data-app="${id}" href="${esc(inApp(base, page))}" rel="noopener">${name}<span aria-hidden="true">↗</span></a>`).join("")
        + '<button type="button" id="pick-copy">Copy the link</button><p class="hint">In another Solana wallet, such as Jupiter, paste the link into the wallet\'s own browser.</p>';
      $("#pick-copy").onclick = async (e) => { const b = e.currentTarget; try { await navigator.clipboard.writeText(page); b.textContent = "Link copied"; } catch { b.textContent = "Copy it from the address bar"; } };
    } else if (none) {
      box.innerHTML = '<p>No Solana wallet was found in this browser.</p><p class="hint">Install a Solana wallet extension such as Phantom, Solflare, Backpack or Jupiter, then reload this page.</p>';
    }
    for (const w of state.wallets) {
      const b = document.createElement("button");
      b.type = "button";
      if (typeof w.icon === "string" && w.icon.startsWith("data:image/")) { const i = new Image(); i.src = w.icon; i.alt = ""; b.append(i); }
      b.append(w.name);
      b.onclick = () => { dlg.close(); resolve(w); };
      box.append(b);
    }
    const done = () => { dlg.removeEventListener("close", done); resolve(null); };
    dlg.addEventListener("close", done);
    $("[data-close]", dlg).onclick = () => dlg.close();
    dlg.showModal ? dlg.showModal() : dlg.setAttribute("open", "");
    if (PHONE) { dlg.tabIndex = -1; dlg.focus(); }
  });
}
async function connect() {
  if (state.account) return state.account;
  let w = state.wallets.length === 1 ? state.wallets[0] : null;
  const last = localStorage.getItem("zcc.wallet");
  if (!w && last) w = state.wallets.find((x) => x.name === last) || null;
  if (!w) w = await pickWallet();
  if (!w) return null;
  const got = await w.features["standard:connect"].connect();
  const list = got?.accounts || w.accounts || [];
  const account = list.find((a) => (a.chains || []).some((c) => String(c).startsWith("solana:"))) || list[0];
  if (!account) throw new Error("The wallet did not share an account.");
  state.wallet = w; state.account = account;
  localStorage.setItem("zcc.wallet", w.name);
  paintWallet(); refreshHolding();
  return account;
}
async function disconnect() {
  try { await state.wallet?.features?.["standard:disconnect"]?.disconnect(); } catch {}
  state.wallet = null; state.account = null; state.keys = null; state.holding = null;
  localStorage.removeItem("zcc.wallet");
  paintWallet(); paintHolding();
}
for (const b of $$("[data-wallet]")) b.addEventListener("click", async () => { try { state.account ? await disconnect() : await connect(); } catch {} });

// The visitor's private address: the same one as on the home page, from the same wallet signature.
async function openKeys() {
  if (state.keys) return state.keys;
  const account = await connect();
  if (!account) return null;
  const feature = state.wallet.features["solana:signMessage"];
  if (!feature) throw new Error("This wallet cannot sign a message. Try another wallet.");
  const res = await feature.signMessage({ account, message: te.encode(Z.SIGN_TEXT) });
  const signature = res?.[0]?.signature;
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new Error("The wallet returned an unexpected signature.");
  state.keys = Z.keysFromSignature(signature);
  return state.keys;
}
// The wallet signs; the launchpad relays what it signed.
async function signAndSend(transaction) {
  const f = state.wallet.features["solana:signTransaction"];
  if (!f) throw new Error("This wallet cannot sign a transaction. Try another wallet.");
  const res = await f.signTransaction({ account: state.account, transaction: unb64(transaction), chain: "solana:mainnet" });
  const signed = res?.[0]?.signedTransaction;
  if (!(signed instanceof Uint8Array)) throw new Error("The wallet returned nothing to send.");
  return { signed, send: async () => (await api("/send", { transaction: b64(signed) })).signature };
}

/* ── the list ── */
const face = (c) => (c.image ? `<img src="${esc(c.image)}" alt="" loading="lazy" width="56" height="56">` : `<span class="ph" aria-hidden="true">${esc(c.symbol.slice(0, 2))}</span>`);
function card(c) {
  const onCurve = c.stage !== "pool";
  return `<a class="pcard" href="#/c/${c.id}">
    <div class="top">${face(c)}<div class="nm"><b>${esc(c.name)}</b><span>$${esc(c.symbol)}</span></div></div>
    <dl class="pnums"><div><dt>Market cap</dt><dd>${c.marketCap !== undefined ? capOf(c) : "…"}</dd></div><div class="v"><dt>In its vault</dt><dd>${sol(c.vault.lamports)}</dd></div></dl>
    ${onCurve && c.progress !== undefined ? `<div class="prog" role="img" aria-label="${Math.round(c.progress * 100)}% of the curve"><i style="width:${(c.progress * 100).toFixed(1)}%"></i></div>` : ""}
    <div class="foot2"><span>${c.raised === undefined ? "" : onCurve ? sol(c.raised).replace(" SOL", "") + " of 85 SOL raised" : "in its Raydium pool"}</span><span>${short(c.mint)}</span></div></a>`;
}
function officialCard(o) {
  const cap = o.marketCap !== undefined ? capOf(o) : "";
  return `<a class="pcard" href="./#token"><span class="tag">Official token</span>
    <div class="top"><img src="assets/icon-192.png" alt="" width="56" height="56"><div class="nm"><b>Zcash Classic</b><span>$${esc(o.symbol)}</span></div></div>
    <dl class="pnums">${cap ? `<div><dt>Market cap</dt><dd>${cap}</dd></div>` : ""}<div class="v"><dt>In the layer</dt><dd>enters, pays, exits</dd></div></dl>
    <div class="foot2"><span>the token the layer carries</span><span>${short(o.mint)}</span></div></a>`;
}
async function loadList() {
  const box = $("#cards");
  try {
    const [pad, list] = await Promise.all([api(""), api("/coins")]);
    state.pad = pad;
    const cards = [list.official ? officialCard(list.official) : "", ...list.coins.map(card)].join("");
    box.innerHTML = cards + (list.coins.length ? "" : `<div class="pempty"><p>No coin has been launched here yet. The first one takes one signature and about 0.021 SOL.</p><a class="btn b1" href="#/launch">Launch a coin</a></div>`);
    paintFacts(pad);
  } catch (e) { if (!box.querySelector(".pcard")) box.innerHTML = `<p class="hint">${esc(explain(e))}</p>`; }
}
function paintFacts(pad) {
  const rows = [];
  if (pad.mode === "open") rows.push(["Platform on Raydium LaunchLab", out(scan("account", pad.platform), pad.platform)], ["Launchpad treasury on Solana", out(scan("account", pad.treasury), pad.treasury)]);
  rows.push(["Memo of a burn", "<code>" + esc(pad.memos?.burn || "zcr:1:<coin id>:<one-time address>:<hint>") + "</code>"], ["Memo that credits a vault", "<code>" + esc(pad.memos?.sweep || "zcd:1:<coin vault>") + "</code>"]);
  $("#facts").innerHTML = rows.map(([k, v]) => `<div><span class="pkey">${k}</span>${v}</div>`).join("");
}

/* ── launch ── */
let picture = "";
async function readPicture(file) {
  const bmp = await createImageBitmap(file), side = Math.min(bmp.width, bmp.height), c = document.createElement("canvas");
  c.width = c.height = 400;
  c.getContext("2d").drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 400, 400);
  for (const [type, q] of [["image/webp", 0.86], ["image/jpeg", 0.86], ["image/jpeg", 0.7], ["image/jpeg", 0.5]]) {
    const url = c.toDataURL(type, q);
    if (url.startsWith("data:" + type) && url.length < 280_000) return url;
  }
  throw new Error("This picture could not be made small enough.");
}
$("#lf-file").addEventListener("change", async (e) => {
  const file = e.target.files?.[0], img = $("#lf-preview");
  picture = ""; img.hidden = true;
  if (!file) return;
  try { picture = await readPicture(file); img.src = picture; img.hidden = false; }
  catch (err) { say($("#lf-msg"), esc(explain(err).includes("small") ? explain(err) : "This file could not be read as a picture."), "bad"); e.target.value = ""; }
});
const firstBuy = () => { const t = $("#lf-buy").value.trim(); if (!t) return 0n; try { return T.solToLamports(t); } catch { return -1n; } };
$("#lf-buy").addEventListener("input", () => { const v = firstBuy(); $("#lf-cost").textContent = v > 0n ? "about " + sol(21_400_000n + v) : "about 0.021 SOL"; });
$("#lf-mine").addEventListener("click", async () => {
  try { const k = await openKeys(); if (k) { $("#lf-payout").value = k.address; say($("#lf-msg"), "Your private address is filled in. It is the one the home page gives this wallet.", "ok"); } }
  catch (e) { say($("#lf-msg"), esc(explain(e)), "bad"); }
});
function progress(step) {
  const list = $("#lf-prog"); list.hidden = step < 0;
  $$("li", list).forEach((li, i) => { li.className = i < step ? "done" : i === step ? "on" : ""; });
}
$("#lf").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("#lf-msg"), go = $("#lf-go");
  const name = $("#lf-name").value.trim(), symbol = $("#lf-symbol").value.trim().toUpperCase(), payout = $("#lf-payout").value.trim(), buy = firstBuy();
  const wrong = (el, text) => { el.setAttribute("aria-invalid", "true"); el.focus(); say(msg, text, "bad"); };
  for (const el of $$("[aria-invalid]", e.target)) el.removeAttribute("aria-invalid");
  if (name.length < 2) return wrong($("#lf-name"), "Give the coin a name of 2 to 32 characters.");
  if (!/^[A-Z0-9]{2,10}$/.test(symbol)) return wrong($("#lf-symbol"), "The ticker is 2 to 10 letters or digits.");
  if (buy < 0n || buy > 20_000_000_000n) return wrong($("#lf-buy"), "The first buy is between 0 and 20 SOL.");
  try { Z.decodeAddress(payout); } catch { return wrong($("#lf-payout"), "Your private address starts with zcc1. Press “Use mine” to fill it in from your wallet."); }
  go.disabled = true;
  try {
    const account = await connect();
    if (!account) { go.disabled = false; return; }
    progress(0); say(msg, "Preparing the launch and rehearsing it on Solana…");
    const made = await api("/coins", { name, symbol, description: $("#lf-about").value, image: picture || undefined, x: $("#lf-x").value.trim(), web: $("#lf-web").value.trim(), launcher: account.address, payout, firstBuyLamports: buy.toString() });
    progress(1); say(msg, `This launch costs ${sol(made.costLamports)} in all. The coin's address will be <code>${esc(made.mint)}</code>. Approve it in your wallet…`);
    const signed = await signAndSend(made.transaction);
    progress(2); say(msg, "Sending to Solana…");
    const signature = await signed.send();
    await api("/launch/sent", { id: made.id, signature });
    progress(3); say(msg, "Sent. Waiting for Solana to show the curve… " + out(scan("tx", signature), "see the transaction"));
    for (let i = 0; i < 48; i++) {
      const c = await api("/coin?id=" + made.id).catch(() => null);
      if (c && c.stage !== "draft") { progress(4); location.hash = "#/c/" + made.id; go.disabled = false; return; }
      await wait(2500);
    }
    say(msg, "Solana has not shown the curve yet. The coin will appear in the list as soon as it does. " + out(scan("tx", signature), "See the transaction"), "bad");
  } catch (err) { progress(-1); say(msg, esc(explain(err)), "bad"); }
  go.disabled = false;
});

/* ── one coin ── */
const side = () => $('input[name="side"]:checked').value;
function paintCoin(c) {
  state.coin = c;
  const onCurve = c.stage !== "pool";
  $("#c-head").innerHTML = `${c.image ? `<img src="${esc(c.image)}" alt="" width="84" height="84">` : `<span class="ph" aria-hidden="true">${esc(c.symbol.slice(0, 2))}</span>`}
    <div><h2>${esc(c.name)}<small>$${esc(c.symbol)}</small></h2>
    <p class="sub"><button type="button" id="c-copy" title="Copy the coin's address">${short(c.mint, 6)} ⧉</button>${out(scan("token", c.mint), "Solscan ↗")}${c.x ? out(c.x, "X ↗") : ""}${c.web ? out(c.web, "Website ↗") : ""}<span>launched ${when(c.launchedAt)} by ${short(c.launcher)}</span></p></div>
    ${c.description ? `<p class="about">${esc(c.description)}</p>` : ""}
    <div class="cstats">
      <div><span class="pkey">Market cap</span><b>${c.marketCap !== undefined ? capOf(c) : "…"}</b></div>
      <div><span class="pkey">Price of 1M coins</span><b>${c.price !== undefined ? sol(c.price * 1e15) : "…"}</b></div>
      <div><span class="pkey">${onCurve ? "Raised on the curve" : "Trades in"}</span><b>${onCurve ? (c.raised !== undefined ? sol(c.raised).replace(" SOL", "") + " of 85 SOL" : "…") : "its Raydium pool"}</b>${onCurve && c.progress !== undefined ? `<div class="prog"><i style="width:${(c.progress * 100).toFixed(1)}%"></i></div>` : ""}</div>
      <div><span class="pkey">Circulating · burned</span><b>${c.circulating !== undefined ? coins(c.circulating) + " · " + coins(c.burned) : "…"}</b></div>
    </div>`;
  $("#c-copy").onclick = async (e) => { try { await navigator.clipboard.writeText(c.mint); e.currentTarget.textContent = "copied"; } catch {} };
  $("#c-trade-on").hidden = !onCurve; $("#c-trade-off").hidden = onCurve;
  if (!onCurve) $("#c-raydium").href = c.tradeAt;
  $("#v-now").textContent = sol(c.vault.lamports);
  const lines = [["Received since launch", sol(c.vault.received)], ["Paid to burners", sol(c.vault.paidToBurners)], ["Paid to the launcher", sol(c.vault.paidToLauncher)]];
  if (c.feesWaitingOnSolana !== undefined && BigInt(c.feesWaitingOnSolana) > 0n) lines.push(["Fees waiting on Solana", sol(c.feesWaitingOnSolana)]);
  if (c.redeemPerMillion !== undefined) lines.push(["Burning 1M coins pays", sol(c.redeemPerMillion)]);
  $("#v-lines").innerHTML = lines.map(([k, v]) => `<li><span>${k}</span><b>${v}</b></li>`).join("");
  $("#c-burns").innerHTML = c.burns.length ? c.burns.map((x) => `<div class="it"><b>${coins(x.burned)} burned${x.paid ? " · " + sol(x.paid) + " paid" : ""}</b><span class="st ${x.state}">${x.state === "paid" ? "paid" : x.state === "empty" ? "vault was empty" : "waiting"}</span><small>${when(x.at)} · ${out(scan("tx", x.signature), short(x.signature, 8))}</small></div>`).join("") : "<p>No burn yet.</p>";
  $("#c-sweeps").innerHTML = c.sweeps.length ? c.sweeps.map((x) => `<div class="it"><b>${sol(x.lamports)}</b><span class="st">into the layer</span><small>${when(x.at)} · ${out(scan("tx", x.signature), short(x.signature, 8))}</small></div>`).join("") : "<p>Fees move once 0.01 SOL is waiting.</p>";
  $("#c-facts").innerHTML = [["Coin on Solana", out(scan("token", c.mint), c.mint)], ["Creator of its pool: the coin's own wallet", out(scan("account", c.solanaWallet), c.solanaWallet)], ["Its vault, an address of the layer", "<code>" + esc(c.vault.address) + "</code>"], ["Memo of a burn of this coin", "<code>" + esc(c.memos.burn) + "</code>"]].map(([k, v]) => `<div><span class="pkey">${k}</span>${v}</div>`).join("");
  paintSide(); paintHolding();
}
function paintSide() {
  const buy = side() === "buy", c = state.coin;
  $("#c-amount-lab").textContent = buy ? "Amount, in SOL" : "Amount, in coins";
  $("#c-amount").placeholder = buy ? "0.1" : "1000000";
  $("#c-go").textContent = (buy ? "Buy $" : "Sell $") + (c ? c.symbol : "");
  $("#c-max").hidden = buy || !state.holding || BigInt(state.holding.units) === 0n;
}
function paintHolding() {
  const h = state.holding;
  $("#b-max").hidden = !h || BigInt(h.units) === 0n;
  paintSide();
}
async function refreshHolding() {
  if (!state.account || !state.coin || state.view !== "coin") return;
  try { state.holding = await api("/holding?id=" + state.coin.id + "&owner=" + state.account.address); } catch { state.holding = null; }
  paintHolding();
}
const typed = (el, decimals) => { const t = el.value.trim(); if (!t) return 0n; try { return decimals === 9 ? T.solToLamports(t) : T.textToUnits(t, decimals); } catch { return -1n; } };
let quoting = 0;
async function quoteTrade() {
  const c = state.coin, el = $("#c-quote"), buy = side() === "buy", amount = typed($("#c-amount"), buy ? 9 : 6), turn = ++quoting;
  if (amount <= 0n) { el.textContent = amount < 0n ? "This is not an amount." : "Type an amount to see what you get."; return; }
  await wait(250); if (turn !== quoting) return;
  try {
    const q = await api(`/quote?id=${c.id}&side=${buy ? "buy" : "sell"}&amount=${amount}`);
    if (turn !== quoting) return;
    el.textContent = buy ? `You get about ${coins(q.receive)} $${c.symbol}. ${sol(q.toCreatorWallet)} of this trade goes to the vault.` + (q.capped ? " The curve has room for " + sol(q.pay) + " only." : "")
      : `You get about ${sol(q.receive)}. ${sol(q.toCreatorWallet)} of this trade goes to the vault.`;
  } catch (e) { if (turn === quoting) el.textContent = explain(e); }
}
let burnQuoting = 0;
async function quoteBurn() {
  const c = state.coin, el = $("#b-quote"), amount = typed($("#b-amount"), 6), turn = ++burnQuoting;
  if (amount <= 0n) { el.textContent = amount < 0n ? "This is not an amount." : "A burn cannot be undone. The vault pays your share inside the layer, to a one-time address of your private address."; return; }
  await wait(250); if (turn !== burnQuoting) return;
  try {
    const q = await api(`/burn/quote?id=${c.id}&amount=${amount}`);
    if (turn !== burnQuoting) return;
    el.textContent = BigInt(q.receiveLamports) > 0n ? `The vault pays about ${sol(q.receiveLamports)} for this burn: ${sol(q.vaultLamports)} \u00d7 ${coins(q.burn)} \u00f7 ${coins(q.circulating)} circulating. A burn cannot be undone.` : "The vault would pay nothing for this burn.";
  } catch (e) { if (turn === burnQuoting) el.textContent = explain(e); }
}
for (const r of $$('input[name="side"]')) r.addEventListener("change", () => { $("#c-amount").value = ""; paintSide(); quoteTrade(); });
$("#c-amount").addEventListener("input", quoteTrade);
$("#b-amount").addEventListener("input", quoteBurn);
const whole = (units) => T.unitsToText(BigInt(units), 6);
$("#c-max").addEventListener("click", () => { $("#c-amount").value = whole(state.holding.units); quoteTrade(); });
$("#b-max").addEventListener("click", () => { $("#b-amount").value = whole(state.holding.units); quoteBurn(); });

$("#c-go").addEventListener("click", async () => {
  const c = state.coin, msg = $("#c-msg"), go = $("#c-go"), buy = side() === "buy", amount = typed($("#c-amount"), buy ? 9 : 6);
  if (amount <= 0n) { say(msg, "Type an amount first.", "bad"); $("#c-amount").focus(); return; }
  go.disabled = true;
  try {
    const account = await connect();
    if (!account) { go.disabled = false; return; }
    say(msg, "Rehearsing the trade on Solana…");
    const built = await api("/trade/build", { id: c.id, owner: account.address, side: buy ? "buy" : "sell", amount: amount.toString() });
    say(msg, "Approve it in your wallet…");
    const signed = await signAndSend(built.transaction);
    say(msg, "Sending to Solana…");
    const signature = await signed.send();
    say(msg, (buy ? `Bought about ${coins(built.quote.receive)} $${esc(c.symbol)}. ` : `Sold for about ${sol(built.quote.receive)}. `) + out(scan("tx", signature), "See the transaction"), "ok");
    $("#c-amount").value = "";
    await wait(1500); loadCoin(c.id); refreshHolding();
  } catch (e) { say(msg, esc(explain(e)) + (e.extra?.tradeAt ? " " + out(e.extra.tradeAt, "Trade on Raydium") : ""), "bad"); }
  go.disabled = false;
});

$("#b-go").addEventListener("click", async () => {
  const c = state.coin, msg = $("#b-msg"), go = $("#b-go"), amount = typed($("#b-amount"), 6);
  if (amount <= 0n) { say(msg, "Type how many coins to burn.", "bad"); $("#b-amount").focus(); return; }
  go.disabled = true;
  try {
    say(msg, "Your wallet signs one message to open your private address…");
    const keys = await openKeys();
    if (!keys) { go.disabled = false; say(msg, ""); return; }
    // A fresh one-time address of the visitor's own private address: only this page knows whose it is.
    const pay = await Z.preparePayment(keys.address, "Burn · $" + c.symbol);
    say(msg, "Rehearsing the burn on Solana…");
    const built = await api("/burn/build", { id: c.id, owner: state.account.address, amount: amount.toString(), to: pay.oneTimeAddress, hint: pay.memo });
    say(msg, `Burning ${coins(built.burn)} $${esc(c.symbol)} for about ${sol(built.receiveLamports)}. Approve it in your wallet…`);
    const signed = await signAndSend(built.transaction);
    say(msg, "Sending to Solana…");
    const signature = await signed.send();
    $("#b-amount").value = "";
    say(msg, "Burned. The vault pays once Solana has made the burn final, usually within a minute or two… " + out(scan("tx", signature), "see the burn"));
    for (let i = 0; i < 60; i++) {
      await wait(4000);
      const s = await api("/burn/sent", { id: c.id, signature }).catch(() => null);
      if (s && s.state === "paid") { say(msg, `Paid: ${sol(s.paid)} is inside the layer, on a one-time address of yours. Open the ${'<a href="./#address">Collect tab</a>'} with this wallet to pay with it or exit it to Solana.`, "ok"); break; }
      if (s && s.state === "empty") { say(msg, "The burn is final, but the vault held nothing to pay for it.", "bad"); break; }
    }
    loadCoin(c.id); refreshHolding();
  } catch (e) { say(msg, esc(explain(e)), "bad"); }
  go.disabled = false;
});

async function loadCoin(id) {
  try {
    const c = await api("/coin?id=" + encodeURIComponent(id));
    if (state.view !== "coin") return;
    if (c.stage === "draft") { $("#c-head").innerHTML = `<div><h2>${esc(c.name)}<small>$${esc(c.symbol)}</small></h2><p class="sub">Waiting for Solana to show this coin's curve.</p></div>`; return; }
    const firstTime = !state.coin || state.coin.id !== c.id;
    paintCoin(c);
    if (firstTime) { refreshHolding(); for (const m of ["#c-msg", "#b-msg"]) say($(m), ""); }
  } catch (e) { if (!state.coin) $("#c-head").innerHTML = `<div><h2>Not found</h2><p class="sub">${esc(explain(e))}</p></div>`; }
}

/* ── which view ── */
function route() {
  const hash = location.hash || "#/", coin = /^#\/c\/([0-9a-f]{12}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(hash);
  const view = coin ? "coin" : hash === "#/launch" ? "launch" : "home";
  clearInterval(state.timer);
  if (view !== state.view || coin) { state.coin = coin && state.coin && state.coin.id === coin[1] ? state.coin : null; state.holding = null; }
  state.view = view; document.body.dataset.view = view;
  if (view === "home") {
    loadList(); state.timer = setInterval(() => { if (!document.hidden) loadList(); }, 9000);
    if (hash === "#/how") requestAnimationFrame(() => $("#how").scrollIntoView()); else if (hash === "#/") scrollTo(0, 0);
  } else if (view === "coin") {
    if (!state.coin) { $("#c-head").innerHTML = '<p class="hint">Reading the coin…</p>'; for (const id of ["#v-now", "#v-lines", "#c-burns", "#c-sweeps", "#c-facts"]) $(id).innerHTML = ""; }
    loadCoin(coin[1]); state.timer = setInterval(() => { if (!document.hidden) loadCoin(coin[1]); }, 7000);
    scrollTo(0, 0);
  } else scrollTo(0, 0);
  $("#links").classList.remove("open"); $(".menu").setAttribute("aria-expanded", "false");
}
addEventListener("hashchange", route);
$(".menu").addEventListener("click", () => { const open = $("#links").classList.toggle("open"); $(".menu").setAttribute("aria-expanded", open); });

fetch("links.json").then((r) => r.json()).then((l) => {
  for (const a of $$('[data-link="x"]')) { if (l.x) { a.href = l.x; a.target = "_blank"; a.rel = "noopener"; } else a.addEventListener("click", (e) => e.preventDefault()); }
  for (const a of $$('[data-link="github"]')) { a.href = l.github || "docs.html"; if (l.github) { a.target = "_blank"; a.rel = "noopener"; } }
  if (l.ca) {
    const b = $(".ca"); b.hidden = false; $("span", b).textContent = short(l.ca, 4);
    b.addEventListener("click", async () => { try { await navigator.clipboard.writeText(l.ca); $("span", b).textContent = "copied"; setTimeout(() => ($("span", b).textContent = short(l.ca, 4)), 1400); } catch {} });
  }
}).catch(() => {});
paintWallet();
route();
