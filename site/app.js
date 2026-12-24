// Zcash Classic · the page. Keys live in this tab's memory and nowhere else.
import { Z, T, L, Q } from "./assets/engine.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const te = new TextEncoder();
const short = (a, n = 4) => (a.length > 2 * n + 3 ? a.slice(0, n) + "…" + a.slice(-n) : a);
const scan = (kind, id) => "https://solscan.io/" + kind + "/" + id;
const link = (href, text) => `<a href="${href}" target="_blank" rel="noopener">${text}</a>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// A public address that holds SOL, used only as the payer of simulations. Nothing is ever signed for it.
const SIM_PAYER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const state = { wallets: [], wallet: null, account: null, keys: null, q: null, found: [], busy: false };
const tok = () => layer.info?.token || null; // the layer's token, when it carries one
const units = (n) => T.unitsToText(n, tok()?.decimals ?? 6);
const sym = () => "$" + (tok()?.symbol || "");
const layer = { on: document.documentElement.dataset.layer === "on", info: null, chain: null, state: null, head: null, blocks: [], mine: [], scanned: 0, scannedFor: null };

/* ── talking to Solana, through the site's narrow relay ── */
async function rpc(method, params = []) {
  let r, j;
  // A busy or silent node is asked again, twice, before the page gives up. Sending the same signed transaction twice is harmless.
  for (let turn = 0; ; turn++) {
    try { r = await fetch("/api/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }); }
    catch { if (turn < 2) { await wait(700 * (turn + 1)); continue; } throw new Error("The network did not answer. Check your connection and try again."); }
    j = await r.json().catch(() => null);
    const busy = r.status >= 502 || (r.status === 429 && j?.error?.code === "node-busy");
    if (busy && turn < 2) { await wait(900 * (turn + 1)); continue; }
    break;
  }
  if (!j) throw new Error("The Solana relay did not answer. Try again in a moment.");
  if (j.error) throw Object.assign(new Error(j.error.message || "Solana refused the request."), { rpc: j.error });
  return j.result;
}
async function confirmed(signature) {
  for (let i = 0; i < 40; i++) {
    const s = (await rpc("getSignatureStatuses", [[signature]])).value[0];
    if (s?.err) throw new Error("Solana rejected the transaction: " + JSON.stringify(s.err));
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return true;
    await wait(1500);
  }
  return false;
}
function explain(e) {
  const m = String(e?.message || e || "");
  if (/reject|denied|declin|cancel|closed/i.test(m)) return "You declined in your wallet. Nothing was sent.";
  if (/insufficient|InsufficientFunds|0x1\b/i.test(m)) return "This wallet does not hold enough SOL for that amount and the network fee.";
  if (/blockhash/i.test(m)) return "That took too long and the transaction expired. Try again.";
  return m || "Something went wrong. Try again.";
}
function say(el, text, kind = "") {
  el.className = "msg" + (kind ? " " + kind : "");
  el.innerHTML = text;
}

/* ── wallets (Wallet Standard) ── */
function register(...list) {
  for (const w of list) {
    if (!w?.features?.["standard:connect"] || !(w.chains || []).some((c) => String(c).startsWith("solana:"))) continue;
    if (!state.wallets.some((x) => x.name === w.name)) state.wallets.push(w);
  }
  return () => {};
}
const api = Object.freeze({ register });
window.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(api); } catch {} });
try {
  const ready = new Event("wallet-standard:app-ready");
  Object.defineProperty(ready, "detail", { value: api });
  window.dispatchEvent(ready);
} catch {}

/* ── phones: their browsers carry no wallet extension, so the page offers to reopen itself inside a wallet app ── */
const PHONE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const HOME = location.origin + "/";
// Each wallet's documented link that opens a page in its own browser: the page and the asking site, both URL-encoded.
const WALLET_APPS = [
  ["phantom", "Phantom", "https://phantom.com/ul/browse/"],
  ["solflare", "Solflare", "https://solflare.com/ul/v1/browse/"],
  ["backpack", "Backpack", "https://backpack.app/ul/v1/browse/"],
];
const inApp = (base, page) => base + encodeURIComponent(page) + "?ref=" + encodeURIComponent(HOME);
const flash = (b, text) => { const old = b.dataset.label || b.textContent; b.dataset.label = old; b.textContent = text; setTimeout(() => (b.textContent = old), 1600); };
// A link that opens the Pay tab with an address filled in. The address is public by design; it sits after the #, so no server sees it.
const payLink = (address) => HOME + "#pay=" + address;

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
    $("#pick-h").textContent = !state.wallets.length && PHONE ? "Open in your wallet" : "Connect a wallet";
    if (!state.wallets.length && PHONE) {
      // No extension in a phone's browser: the same page, reopened inside the wallet app, finds the wallet there.
      const page = location.href;
      box.innerHTML = '<p>A phone\'s browser has no wallet extension. Open this page inside your wallet app and connect there.</p>'
        + WALLET_APPS.map(([id, name, base]) => `<a data-app="${id}" href="${esc(inApp(base, page))}" rel="noopener">${name}<span aria-hidden="true">↗</span></a>`).join("")
        + '<button type="button" id="pick-copy">Copy the link</button><p class="hint">In another Solana wallet, such as Jupiter, paste the link into the wallet\'s own browser.</p>';
      $("#pick-copy").onclick = async (e) => { try { await navigator.clipboard.writeText(page); flash(e.currentTarget, "Link copied"); } catch { flash(e.currentTarget, "Copy it from the address bar"); } };
    } else if (!state.wallets.length) {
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
    // On a phone nothing was reached by keyboard: the sheet itself takes the focus, not its first link.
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
  const out = await w.features["standard:connect"].connect();
  const account = (out?.accounts || w.accounts || []).find((a) => (a.chains || []).some((c) => String(c).startsWith("solana:"))) || (out?.accounts || w.accounts || [])[0];
  if (!account) throw new Error("The wallet did not share an account.");
  state.wallet = w; state.account = account;
  localStorage.setItem("zcc.wallet", w.name);
  paintWallet();
  return account;
}
async function disconnect() {
  try { await state.wallet?.features?.["standard:disconnect"]?.disconnect(); } catch {}
  state.wallet = null; state.account = null;
  localStorage.removeItem("zcc.wallet");
  paintWallet();
}
for (const b of $$("[data-wallet]")) b.addEventListener("click", async () => {
  try { state.account ? await disconnect() : await connect(); } catch (e) { say($("#rx-msg"), esc(explain(e)), "bad"); }
});

/* ── tabs ── */
const tabs = $$('[role="tab"]');
function show(name) {
  for (const t of tabs) {
    const on = t.id === "tab-" + name;
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
    $("#" + t.getAttribute("aria-controls")).hidden = !on;
  }
}
tabs.forEach((t, i) => {
  t.addEventListener("click", () => show(t.id.slice(4)));
  t.addEventListener("keydown", (e) => {
    const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const seen = tabs.filter((x) => x.offsetParent !== null);
    const n = seen[(seen.indexOf(t) + d + seen.length) % seen.length];
    n.focus(); show(n.id.slice(4));
  });
});
for (const b of $$("[data-go]")) b.addEventListener("click", () => {
  show(b.dataset.go);
  if (b.dataset.asset) { const r = $('input[name="en-asset"][value="' + b.dataset.asset + '"]'); if (r) { r.checked = true; paintHints(); } }
  $("#address").scrollIntoView();
});
if (/^#(send|collect|receive|enter)$/.test(location.hash)) show(location.hash.slice(1));
function fromPayLink() {
  const m = /^#pay=(zcc1[0-9a-z]{20,200})$/.exec(location.hash);
  if (!m) return;
  try { Z.decodeAddress(m[1]); } catch { return; }
  show("send");
  $("#tx-to").value = m[1];
  say($("#tx-msg"), "This link filled in the address to pay. Check it with the person who sent it before you send.");
  $("#address").scrollIntoView();
}
addEventListener("hashchange", fromPayLink);

/* ── receive ── */
function paintKeys() {
  const k = state.keys;
  Object.assign(layer, { mine: [], scanned: 0, scannedFor: null });
  if (layer.on) refreshLayer().catch(() => {});
  $("#rx-closed").hidden = !!k;
  $("#rx-open-box").hidden = !k;
  if (!k) { $("#cl-list").innerHTML = ""; $("#cl-dest").hidden = true; $("#cl-count").textContent = ""; state.found = []; return; }
  $("#rx-address").textContent = k.address;
  $("#rx-view").textContent = k.viewKey || "";
  $("#rx-kind").textContent = k.kind === "wallet" ? "from your wallet" : k.kind === "test" ? "test key · this tab only" : "view only";
  $(".more", $("#rx-open-box")).hidden = k.kind === "view";
  $("#cl-intro").textContent = k.kind === "view" ? "You are watching with a viewing key: you can see payments and notes, not collect them." : "Your browser reads the public list of payments and tries each one with your key. Nobody else can tell which are yours.";
}
$("#rx-open").addEventListener("click", async () => {
  const msg = $("#rx-msg");
  try {
    const account = await connect();
    if (!account) return;
    const feature = state.wallet.features["solana:signMessage"];
    if (!feature) throw new Error("This wallet cannot sign a message. Try another wallet.");
    say(msg, "Approve the message in your wallet…");
    const out = await feature.signMessage({ account, message: te.encode(Z.SIGN_TEXT) });
    const signature = out?.[0]?.signature;
    if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new Error("The wallet returned an unexpected signature.");
    const keys = { ...Z.keysFromSignature(signature), kind: "wallet" };
    const memo = "zcc.address." + account.address, before = localStorage.getItem(memo);
    localStorage.setItem(memo, keys.address.slice(-12));
    state.keys = keys; paintKeys();
    if (before && before !== keys.address.slice(-12)) say(msg, "This wallet gave a different signature than last time, so this is a different address than the one you had. Do not post it before checking with your wallet's maker.", "bad");
    else say(msg, "Your address is open. Post it wherever people pay you.", "ok");
  } catch (e) { say(msg, esc(explain(e)), "bad"); }
});
$("#rx-test").addEventListener("click", () => {
  state.keys = { ...Z.randomKeys(), kind: "test" }; paintKeys();
  say($("#rx-msg"), "A test key was made in this tab. It disappears when you close or reload the page.");
});
$("#rx-share").addEventListener("click", async (e) => {
  const b = e.currentTarget, url = payLink(state.keys.address);
  const copy = async () => { try { await navigator.clipboard.writeText(url); flash(b, "Link copied"); } catch { say($("#rx-msg"), "Your pay link: " + esc(url)); } };
  if (!navigator.share) return copy();
  // The phone's own share sheet. Closing it without choosing is not an error.
  try { await navigator.share({ title: "Zcash Classic", text: "Pay my private address on Solana.", url }); } catch (err) { if (err?.name !== "AbortError") await copy(); }
});
{
  const paste = $("#tx-paste"), to = $("#tx-to");
  if (!navigator.clipboard?.readText) paste.hidden = true;
  // Takes an address, or a pay link that carries one.
  paste.addEventListener("click", async () => {
    try { const t = (await navigator.clipboard.readText()).trim(); if (t) { to.value = t.replace(/^.*#pay=/, ""); to.dispatchEvent(new Event("input", { bubbles: true })); } }
    catch { to.focus(); }
  });
}
$("#rx-lock").addEventListener("click", () => { state.keys = null; paintKeys(); say($("#rx-msg"), "Locked. Your keys were forgotten by this page."); });
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  const text = $("#" + b.dataset.copy).textContent;
  try { await navigator.clipboard.writeText(text); const old = b.textContent; b.textContent = "Copied"; setTimeout(() => (b.textContent = old), 1400); } catch { b.textContent = "Select and copy"; }
});
$("#vk-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const msg = $("#vk-msg");
  try {
    const k = Z.decodeViewKey($("#vk-in").value);
    state.keys = { ...k, kind: "view" }; paintKeys(); $("#vk-in").value = "";
    say(msg, "Watching " + esc(short(k.address, 10)) + ". Open the Collect tab to look for its payments.", "ok");
    show("collect");
  } catch (err) { say(msg, esc(err.message), "bad"); }
});

/* ── send ── */
function fieldError(id, text) {
  const el = $("#" + id), err = $("#" + id + "-err");
  el.setAttribute("aria-invalid", text ? "true" : "false");
  err.textContent = text || "";
  return !text;
}
const payAsset = () => (useLayer() && tok() && $('input[name="tx-asset"]:checked')?.value === "token" ? "token" : "sol");
const enterAsset = () => (tok() && $('input[name="en-asset"]:checked')?.value === "token" ? "token" : "sol");
function readSendForm() {
  let ok = true, lamports = 0n;
  const to = $("#tx-to").value.trim(), note = $("#tx-note").value;
  try { Z.decodeAddress(to); fieldError("tx-to", ""); } catch (e) { ok = fieldError("tx-to", to ? e.message : "Paste the address of the person you are paying. It starts with zcc1."); }
  try {
    lamports = payAsset() === "token" ? T.textToUnits($("#tx-amount").value, tok().decimals) : T.solToLamports($("#tx-amount").value);
    if (lamports <= 0n) throw new Error("Enter an amount above zero.");
    if (!useLayer() && lamports < T.RENT_FLOOR) throw new Error("Send at least 0.00089088 SOL: Solana does not allow less in a new address.");
    fieldError("tx-amount", "");
  } catch (e) { ok = fieldError("tx-amount", e.message) && ok; }
  ok = fieldError("tx-note", te.encode(note).length > Z.NOTE_MAX ? "The note is too long. Keep it under 95 bytes." : "") && ok;
  return ok ? { to, lamports, note, asset: payAsset() } : null;
}
for (const id of ["tx-to", "tx-amount", "tx-note"]) $("#" + id).addEventListener("blur", () => { if ($("#" + id).value) readSendForm(); });
$("#tx-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("#tx-msg"), btn = $("#tx-send");
  const form = readSendForm();
  if (!form) { ($('[aria-invalid="true"]', $("#tx-form")) || btn).focus(); return; }
  btn.disabled = true;
  try {
    if (useLayer()) { await payInLayer(form, msg); $("#tx-form").reset(); paintHints(); return; }
    const account = await connect();
    if (!account) { say(msg, "Connect a wallet to send. Nothing was sent."); return; }
    say(msg, "Preparing the payment…");
    const pay = await Z.preparePayment(form.to, form.note);
    const blockhash = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;
    const m = T.paymentMessage({ from: account.address, oneTime: pay.oneTime, lamports: form.lamports, memo: pay.memo, blockhash });
    const unsigned = T.wire(m);
    const sim = (await rpc("simulateTransaction", [T.toBase64(unsigned), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }])).value;
    if (sim.err) throw new Error(/Insufficient|0x1/.test(JSON.stringify(sim.err) + (sim.logs || []).join(" ")) ? "insufficient" : "Solana would refuse this payment: " + JSON.stringify(sim.err));
    say(msg, "Approve the transfer of " + T.lamportsToSol(form.lamports) + " SOL in your wallet…");
    const f = state.wallet.features;
    const chain = (account.chains || []).find((c) => c === "solana:mainnet") || "solana:mainnet";
    let signature;
    if (f["solana:signTransaction"]) {
      const out = await f["solana:signTransaction"].signTransaction({ account, transaction: unsigned, chain });
      signature = await rpc("sendTransaction", [T.toBase64(out[0].signedTransaction), { encoding: "base64", preflightCommitment: "confirmed" }]);
    } else if (f["solana:signAndSendTransaction"]) {
      const out = await f["solana:signAndSendTransaction"].signAndSendTransaction({ account, transaction: unsigned, chain });
      signature = Z.base58.encode(out[0].signature);
    } else throw new Error("This wallet cannot sign a transaction. Try another wallet.");
    say(msg, "<span>Sent. Waiting for Solana to confirm… " + link(scan("tx", signature), short(signature, 8)) + '</span><div class="bar"><i></i></div>');
    const done = await confirmed(signature);
    if (done) {
      say(msg, "Paid. " + T.lamportsToSol(form.lamports) + " SOL went to the one-time address " + link(scan("account", pay.oneTimeAddress), short(pay.oneTimeAddress, 6)) + ". Only the recipient can tell it is theirs. " + link(scan("tx", signature), "See the transaction"), "ok");
      $("#tx-form").reset();
    } else {
      say(msg, "Solana has not confirmed this payment after a minute. It may have been dropped. " + link(scan("tx", signature), "Check the transaction") + " before you send again, so you do not pay twice.", "bad");
    }
  } catch (err) { say(msg, esc(explain(err)), "bad"); }
  finally { btn.disabled = false; }
});

/* ── collect ── */
function paintFound() {
  const box = $("#cl-list");
  const canSpend = state.keys && state.keys.s !== undefined;
  const isToken = (p) => p.where === "layer" && p.asset === "token";
  const movable = (p) => (isToken(p) ? p.tokens >= L.MIN_TOKEN_EXIT : p.where === "layer" ? p.balance >= L.MIN_EXIT : p.balance > T.FEE);
  const inLayer = state.found.filter((p) => p.where === "layer").reduce((n, p) => n + p.balance, 0n);
  const tokensIn = state.found.filter(isToken).reduce((n, p) => n + p.tokens, 0n);
  const onChain = state.found.filter((p) => p.where !== "layer").reduce((n, p) => n + p.balance, 0n);
  const sum = layer.on && state.found.length ? '<p class="sum">In the layer <b>' + T.lamportsToSol(inLayer) + " SOL</b>" + (tok() ? " and <b>" + units(tokensIn) + " " + esc(sym()) + "</b>" : "") + " · On Solana <b>" + T.lamportsToSol(onChain) + " SOL</b></p>" : "";
  box.innerHTML = sum + state.found.map((p, i) => {
    const when = p.time ? new Date(p.time * 1000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "";
    const inside = p.where === "layer";
    const where = layer.on ? '<span class="where' + (inside ? " in" : "") + '">' + (inside ? "In the layer" : "On Solana") + "</span>" : "";
    const trail = inside ? "block #" + p.height + " · " + esc(short(p.oneTimeAddress, 6)) : link(scan("account", p.oneTimeAddress), short(p.oneTimeAddress, 6)) + " · " + link(scan("tx", p.signature), "payment");
    const has = isToken(p) ? p.tokens : p.balance;
    const action = movable(p) && canSpend ? '<button class="btn b2 sm" type="button" data-collect="' + i + '">' + (inside ? "Exit" : "Collect") + "</button>" : '<span class="done">' + (movable(p) ? "view only" : has > 0n ? (inside ? "pay with it" : "too small") : inside ? "spent" : "done") + "</span>";
    return '<div class="pay"><div>' + where + "<b>" + (has > 0n ? (isToken(p) ? units(p.tokens) + " " + esc(sym()) : T.lamportsToSol(p.balance) + " SOL") : inside ? "Spent" : "Collected") + "</b>" + (p.note ? '<span class="note"> · “' + esc(p.note) + "”</span>" : "") + "<small>" + esc(when) + " · " + trail + "</small></div>" + action + "</div>";
  }).join("");
  $("#cl-dest").hidden = !(canSpend && state.found.some(movable));
}
async function scanPayments() {
  const msg = $("#cl-msg"), count = $("#cl-count");
  if (!state.keys) { say(msg, "Open your address first, in the Receive tab, or watch one with a viewing key."); return; }
  if (state.busy) return;
  state.busy = true; $("#cl-scan").disabled = true;
  say(msg, '<span>Reading the list of payments…</span><div class="bar"><i></i></div>');
  try {
    const hits = [];
    let before = "", read = 0;
    for (let page = 0; page < 25; page++) {
      const r = await fetch("/api/feed?limit=1000" + (before ? "&before=" + before : ""));
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error?.message || "The list of payments could not be read.");
      for (const p of j.payments) {
        read++;
        const hit = await Z.readPayment(p.memo, state.keys);
        if (hit) hits.push({ ...hit, signature: p.signature, time: p.time, balance: 0n });
      }
      count.textContent = read + " payment" + (read === 1 ? "" : "s") + " tried";
      if (!j.next) break;
      before = j.next;
    }
    for (let i = 0; i < hits.length; i += 100) {
      const part = hits.slice(i, i + 100);
      const res = await rpc("getMultipleAccounts", [part.map((h) => h.oneTimeAddress), { commitment: "confirmed", dataSlice: { offset: 0, length: 0 } }]);
      res.value.forEach((a, k) => { part[k].balance = BigInt(a?.lamports || 0); });
    }
    state.found = [...(await layerFound()), ...hits.map((h) => ({ ...h, where: "solana" }))]; paintFound();
    if (layer.on && layer.head) count.textContent = "Blocks checked up to #" + layer.head.height + " · " + read + " payment" + (read === 1 ? "" : "s") + " on Solana tried";
    const all = state.found, open = all.filter((h) => h.balance > 0n || (h.tokens || 0n) > 0n);
    say(msg, all.length ? `${all.length} payment${all.length === 1 ? "" : "s"} to this address, ${open.length} still holding ${tok() ? "something" : "SOL"}.` : layer.on ? "Nothing at this address yet. Move SOL in from the Enter tab, or post the address and get paid." : "No payment to this address yet. Post it, or send yourself a small one from the Send tab.", all.length ? "ok" : "");
  } catch (e) { say(msg, esc(explain(e)), "bad"); }
  finally { state.busy = false; $("#cl-scan").disabled = false; }
}
$("#cl-scan").addEventListener("click", scanPayments);
async function collect(indexes) {
  const msg = $("#cl-msg");
  let to;
  try { to = T.toKey($("#cl-to").value); } catch { say(msg, "Enter the Solana address that should receive the money.", "bad"); $("#cl-to").focus(); return; }
  if (state.busy) return;
  state.busy = true;
  let done = 0, total = 0n, tokensOut = 0n;
  const exits = [];
  try {
    for (const i of indexes) {
      const p = state.found[i];
      if (!p) continue;
      if (p.where === "layer" && p.asset === "token") {
        if (p.tokens < L.MIN_TOKEN_EXIT || state.keys.s === undefined) continue;
        say(msg, `<span>Exiting ${units(p.tokens)} ${esc(sym())}…</span><div class="bar"><i></i></div>`);
        const out = await layerSubmit(L.signTokenExit({ scalar: Z.oneTimeScalar(state.keys.s, p.tweak), solanaTo: Z.base58.encode(to), amount: p.tokens, nonce: p.nonce, chain: layer.chain }));
        exits.push({ id: out.id, height: out.height });
        tokensOut += p.tokens; done++; p.tokens = 0n; p.nonce++; paintFound();
        continue;
      }
      if (p.where === "layer") {
        if (p.balance < L.MIN_EXIT || state.keys.s === undefined) continue;
        say(msg, `<span>Exiting ${T.lamportsToSol(p.balance)} SOL…</span><div class="bar"><i></i></div>`);
        const out = await layerSubmit(L.signExit({ scalar: Z.oneTimeScalar(state.keys.s, p.tweak), solanaTo: Z.base58.encode(to), lamports: p.balance, nonce: p.nonce, chain: layer.chain }));
        exits.push({ id: out.id, height: out.height });
        total += p.balance - L.EXIT_FEE; done++; p.balance = 0n; p.nonce++; paintFound();
        continue;
      }
      if (p.balance <= T.FEE) continue;
      say(msg, `<span>Collecting ${T.lamportsToSol(p.balance)} SOL…</span><div class="bar"><i></i></div>`);
      const balance = BigInt((await rpc("getBalance", [p.oneTimeAddress, { commitment: "confirmed" }])).value);
      const blockhash = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;
      const tx = T.collectTransaction({ scalar: Z.oneTimeScalar(state.keys.s, p.tweak), to, balance, blockhash });
      const signature = await rpc("sendTransaction", [T.toBase64(tx.bytes), { encoding: "base64", preflightCommitment: "confirmed" }]);
      if (await confirmed(signature)) { p.balance = 0n; done++; total += tx.lamports; paintFound(); }
    }
    const what = [total > 0n || !tokensOut ? T.lamportsToSol(total) + " SOL" : "", tokensOut ? units(tokensOut) + " " + esc(sym()) : ""].filter(Boolean).join(" and ");
    const text = done ? (exits.length ? "Moved " : "Collected ") + `${what} from ${done} payment${done === 1 ? "" : "s"}.` : "Nothing was collected.";
    if (exits.length) {
      say(msg, "<span>" + text + " The exit is sealed in block #" + exits[exits.length - 1].height + '; the vault pays it on Solana within about a minute.</span><div class="bar"><i></i></div>');
      state.busy = false;
      await watchExits(exits, msg, text);
    } else say(msg, text, done ? "ok" : "");
  } catch (e) {
    const m = String(e.message || "");
    say(msg, esc(/rent|InsufficientFundsForRent/i.test(m) ? "The receiving address is new and this payment is too small to open it. Collect to an address that already holds SOL." : explain(e)), "bad");
  } finally { state.busy = false; }
}
$("#cl-list").addEventListener("click", (e) => { const b = e.target.closest("[data-collect]"); if (b) collect([Number(b.dataset.collect)]); });
$("#cl-all").addEventListener("click", () => collect(state.found.map((_, i) => i)));

/* ── check it yourself ── */
function logger(list) {
  list.innerHTML = "";
  return (ok, text) => { const li = document.createElement("li"); li.className = ok ? "ok" : "bad"; li.innerHTML = text; list.append(li); return ok; };
}
$("#ck-math").addEventListener("click", async (e) => {
  const b = e.currentTarget, log = logger($("#ck-math-log"));
  b.disabled = true;
  try {
    const t0 = performance.now();
    const me = Z.randomKeys(), stranger = Z.randomKeys();
    log(true, "Made a private address <small>" + short(me.address, 10) + "</small>");
    const pay = await Z.preparePayment(me.address, "hello");
    log(true, "A payer derived a one-time Solana address <small>" + short(pay.oneTimeAddress, 6) + "</small>");
    const again = await Z.preparePayment(me.address, "hello");
    log(again.oneTimeAddress !== pay.oneTimeAddress, "A second payment to the same address lands somewhere else <small>" + short(again.oneTimeAddress, 6) + "</small>");
    log((await Z.readPayment(pay.memo, stranger)) === null, "A stranger's key finds nothing in the memo");
    const hit = await Z.readPayment(pay.memo, Z.decodeViewKey(me.viewKey));
    log(!!hit && hit.oneTimeAddress === pay.oneTimeAddress && hit.note === "hello", "The viewing key finds the payment and reads the note “hello”");
    const p = Z.oneTimeScalar(me.s, hit.tweak);
    log(Z.base58.encode(Z.publicOf(p)) === pay.oneTimeAddress, "The spend key gives the key of that one-time address");
    const text = te.encode("zcash classic self-test"), sig = Z.signWithScalar(text, p);
    let native = "";
    try {
      const key = await crypto.subtle.importKey("raw", pay.oneTime, { name: "Ed25519" }, false, ["verify"]);
      native = (await crypto.subtle.verify({ name: "Ed25519" }, key, sig, text)) ? " Your browser's own verifier agrees." : " Your browser's verifier disagrees.";
    } catch {}
    log(Z.verify(sig, text, pay.oneTime) && !/disagrees/.test(native), "It signs like any Solana key." + native);
    log(true, "<small>Done in " + Math.round(performance.now() - t0) + " ms, in this tab. Nothing left your browser.</small>");
  } catch (err) { log(false, esc(err.message)); }
  b.disabled = false;
});
$("#ck-sim").addEventListener("click", async (e) => {
  const b = e.currentTarget, log = logger($("#ck-sim-log"));
  b.disabled = true;
  try {
    const me = Z.randomKeys();
    const pay = await Z.preparePayment(me.address, "simulation");
    const hash = async () => (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;
    const m = T.paymentMessage({ from: SIM_PAYER, oneTime: pay.oneTime, lamports: 20_000_000n, memo: pay.memo, blockhash: await hash() });
    const sim = (await rpc("simulateTransaction", [T.toBase64(T.wire(m)), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [pay.oneTimeAddress] } }])).value;
    log(sim.err === null, sim.err === null ? "Mainnet ran a 0.02 SOL payment to a fresh private address <small>" + sim.unitsConsumed + " compute units</small>" : "Mainnet refused the payment: " + esc(JSON.stringify(sim.err)));
    log(sim.accounts?.[0]?.lamports === 20_000_000, "The one-time address " + link(scan("account", pay.oneTimeAddress), short(pay.oneTimeAddress, 6)) + " would hold exactly 0.02 SOL");
    const hit = await Z.readPayment(pay.memo, me);
    const tx = T.collectTransaction({ scalar: Z.oneTimeScalar(me.s, hit.tweak), to: SIM_PAYER, balance: 20_000_000n, blockhash: await hash() });
    const opts = { encoding: "base64", sigVerify: true, commitment: "confirmed" };
    const good = JSON.stringify((await rpc("simulateTransaction", [T.toBase64(tx.bytes), opts])).value.err);
    log(!/Signature/i.test(good), "Mainnet checked the one-time signature and accepted it <small>it then stops with " + esc(good) + ": the address is empty, since nothing was really sent</small>");
    const forged = tx.bytes.slice(); forged[10] ^= 1;
    let bad;
    try { bad = JSON.stringify((await rpc("simulateTransaction", [T.toBase64(forged), opts])).value.err); } catch (x) { bad = String(x.message); }
    log(/Signature/i.test(bad), "With one bit of the signature flipped, mainnet refuses it <small>" + esc(bad) + "</small>");
    log(true, "<small>Simulation only. No transaction was sent and no wallet was used.</small>");
  } catch (err) { log(false, esc(explain(err))); }
  b.disabled = false;
});


/* ── the layer: this page keeps its own copy of the ledger and checks every block ── */
const ago = (t) => { const s = Math.max(0, Math.floor(Date.now() / 1000) - t); return s < 90 ? s + " s ago" : s < 5400 ? Math.round(s / 60) + " min ago" : new Date(t * 1000).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }); };
const clock = (t) => new Date(t * 1000).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const simulated = () => layer.info?.mode === "dev";
const onSolana = (kind, id, text) => (simulated() ? esc(text) : link(scan(kind, id), esc(text)));
const useLayer = () => layer.on && $('input[name="tx-from"]:checked')?.value === "layer";

async function layerInfo() {
  let j = null;
  try { j = await (await fetch("/api/layer")).json(); } catch { return layer.info; }
  layer.info = j && j.open ? j : null;
  const on = !!layer.info;
  if ((document.documentElement.dataset.token === "on") !== !!tok()) {
    document.documentElement.dataset.token = tok() ? "on" : "off";
    if (tok()) { for (const el of $$(".sym")) el.textContent = sym(); for (const el of $$("[data-symtext]")) el.textContent = el.dataset.symtext.replace("{s}", sym()); }
    paintHints();
  }
  if (on !== layer.on) {
    layer.on = on;
    document.documentElement.dataset.layer = on ? "on" : "off";
    try { localStorage.setItem("zcc.layer", on ? "on" : "off"); } catch {}
    if (on) dispatchEvent(new Event("zcc-layer-on"));
    paintHints();
  }
  return layer.info;
}
async function layerSync() {
  if (!layer.info) return;
  if (layer.chain !== layer.info.chain) Object.assign(layer, { chain: layer.info.chain, state: L.newState(), head: L.startOf(layer.info.chain), blocks: [], mine: [], scanned: 0 });
  for (let guard = 0; guard < 60; guard++) {
    const r = await fetch("/api/layer/blocks?from=" + (layer.head.height + 1) + "&limit=200");
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) throw new Error(j?.error?.message || "The layer's blocks could not be read.");
    for (const b of j.blocks) { layer.head = L.accept(layer.state, layer.head, b, layer.chain); layer.blocks.push(b); }
    if (layer.head.height >= j.height || !j.blocks.length) break;
  }
}
// Which entries in the blocks are payments to the open address? Only this page can tell.
async function layerScan() {
  if (!state.keys || !layer.state) return [];
  if (layer.scannedFor !== state.keys.address) Object.assign(layer, { scannedFor: state.keys.address, mine: [], scanned: 0 });
  for (const b of layer.blocks) {
    if (b.height <= layer.scanned) continue;
    for (const tx of b.entries) {
      if (!tx.hint) continue;
      const hit = await Z.readPayment(tx.hint, state.keys);
      if (hit && hit.oneTimeAddress === tx.to && !layer.mine.some((m) => m.oneTimeAddress === tx.to)) layer.mine.push({ ...hit, where: "layer", height: b.height, time: b.time, via: tx.kind, asset: tx.kind === "tenter" || tx.kind === "tpay" ? "token" : "sol" });
    }
    layer.scanned = b.height;
  }
  for (const m of layer.mine) { const a = layer.state.accounts.get(m.oneTimeAddress) || { balance: 0n, nonce: 0 }; m.balance = a.balance; m.nonce = a.nonce; m.tokens = layer.state.token.accounts.get(m.oneTimeAddress) || 0n; }
  return layer.mine;
}
const layerBalance = () => layer.mine.reduce((sum, m) => sum + m.balance, 0n);
const layerTokens = () => layer.mine.reduce((sum, m) => sum + (m.tokens || 0n), 0n);
async function layerSubmit(tx) {
  const r = await fetch("/api/layer/entries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(tx) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error(j?.error?.message || "The layer refused this entry.");
  return j;
}
async function refreshLayer() {
  if (!(await layerInfo())) return;
  await layerSync();
  await layerScan();
  paintLayer();
}
function paintHints() {
  const t = tok(), payT = payAsset() === "token", enT = enterAsset() === "token";
  $("#tx-asset-box").hidden = !useLayer();
  $("#tx-amount-lab").textContent = "Amount, in " + (payT ? sym() : "SOL");
  $("#en-amount-lab").textContent = "Amount, in " + (enT ? sym() : "SOL");
  $("#en-amount").placeholder = enT ? "10000" : "0.05";
  $("#tx-amount").placeholder = payT ? "2500" : "0.05";
  $("#en-send").textContent = enT ? "Move " + sym() + " in" : "Enter the layer";
  $("#en-hint").textContent = enT ? "Your wallet signs one transfer of " + sym() + " to the vault's token account. The layer credits it once Solana has finalized it, about a minute." : "Your wallet signs one transfer to the vault. The layer credits it once Solana has finalized it, about a minute.";
  $("#tx-hint").textContent = useLayer() ? "Signed in this page by your one-time address and sealed in the next block. No fee, no minimum." : "Your wallet signs one transfer. The network fee is 0.000005 SOL; the protocol takes nothing.";
  $("#tx-send").textContent = useLayer() ? "Pay in the layer" : "Send";
  if (simulated()) $("#en-hint").textContent = "Local test: Solana is simulated on this machine, so no wallet is asked and no SOL moves.";
}
let paintedHead = -1;
function entryLine(tx) {
  const amount = tx.lamports ? T.lamportsToSol(tx.lamports) + " SOL" : "";
  if (tx.kind === "enter") return ["Enter", amount, "Solana " + onSolana("tx", tx.solana, short(tx.solana, 6)) + " → " + esc(short(tx.to, 6))];
  if (tx.kind === "pay") return ["Pay", amount, esc(short(tx.from, 6)) + " → " + esc(short(tx.to, 6))];
  if (tx.kind === "exit") return ["Exit", amount, esc(short(tx.from, 6)) + " → Solana " + onSolana("account", tx.solanaTo, short(tx.solanaTo, 6))];
  if (tx.kind === "lock") return ["Lock", amount, esc(short(tx.from, 6)) + " → " + esc(short(tx.to, 6)) + " · behind a post-quantum address"];
  if (tx.kind === "qpay") return ["Q-pay", amount, esc(short(tx.from, 6)) + " → " + esc(short(tx.to, 6)) + " · ML-DSA signature"];
  if (tx.kind === "qexit") return ["Q-exit", amount, esc(short(tx.from, 6)) + " → Solana " + onSolana("account", tx.solanaTo, short(tx.solanaTo, 6)) + " · ML-DSA signature"];
  const tamount = tx.amount ? units(tx.amount) + " " + esc(sym()) : "";
  if (tx.kind === "tenter") return ["Enter", tamount, "Solana " + onSolana("tx", tx.solana, short(tx.solana, 6)) + " → " + esc(short(tx.to, 6))];
  if (tx.kind === "tpay") return ["Pay", tamount, esc(short(tx.from, 6)) + " → " + esc(short(tx.to, 6))];
  if (tx.kind === "texit") return ["Exit", tamount, esc(short(tx.from, 6)) + " → Solana " + onSolana("account", tx.solanaTo, short(tx.solanaTo, 6))];
  return ["Receipt", "", "exit " + esc(short(tx.exit, 6)) + " paid on Solana " + onSolana("tx", tx.solana, short(tx.solana, 6))];
}
function paintLayer() {
  const i = layer.info;
  if (!i) return;
  $("#ly-height").textContent = i.height ? "#" + i.height : "None yet";
  $("#ly-time").textContent = i.height ? "Sealed " + ago(i.time) + "." : "The first entry seals the first block.";
  $("#ly-inside").textContent = T.lamportsToSol(i.inside) + " SOL";
  $("#ly-addr").textContent = "On " + i.addresses + " one-time address" + (i.addresses === 1 ? "" : "es") + "." + (i.leaving.count ? " " + T.lamportsToSol(i.leaving.lamports) + " SOL on its way out." : "");
  $("#ly-held").textContent = i.heldOnSolana == null ? "Not readable now" : T.lamportsToSol(i.heldOnSolana) + " SOL";
  $("#ly-vault").innerHTML = simulated() ? "Local test: Solana is simulated on this machine." : "On Solana, at " + link(scan("account", i.vault), esc(short(i.vault, 6))) + ".";
  $("#ly-anchor").textContent = i.anchor ? "#" + i.anchor.height : "None yet";
  $("#ly-anchor-s").innerHTML = i.anchor ? "Its hash is in " + onSolana("tx", i.anchor.signature, short(i.anchor.signature, 6)) + ", " + ago(i.anchor.time) + "." : "A block's hash goes on Solana after it is sealed.";
  $("#ly-live").textContent = "Checked in this tab up to #" + layer.head.height;
  if (state.keys) $("#tx-bal").textContent = T.lamportsToSol(layerBalance()) + " SOL at your address"; else $("#tx-bal").textContent = "No fee, no minimum";
  const t = i.token;
  if (t) {
    $("#tx-bal-sol").textContent = state.keys ? T.lamportsToSol(layerBalance()) + " at your address" : "No fee, no minimum";
    $("#tx-bal-token").textContent = state.keys ? units(layerTokens()) + " at your address" : "No fee, no minimum";
    // Until tokens are inside, the two tiles say how they get there and where they are kept, rather than a bare zero.
    const some = BigInt(t.inside) > 0n || t.leaving.count > 0 || BigInt(t.heldOnSolana || "0") > 0n;
    $("#tk-inside-l").textContent = some ? "Inside the layer" : "Moving in";
    $("#tk-held-l").textContent = some ? "Held by the vault" : "Kept in";
    $("#tk-inside").textContent = some ? units(t.inside) + " " + sym() : "One transfer";
    $("#tk-addr").textContent = some ? "On " + t.addresses + " one-time address" + (t.addresses === 1 ? "" : "es") + "." + (t.leaving.count ? " " + units(t.leaving.amount) + " on its way out." : "") : "From your wallet to the vault's token account. The same amount appears on a one-time address of yours.";
    $("#tk-held").textContent = some ? (t.heldOnSolana === undefined ? "Not readable now" : units(t.heldOnSolana) + " " + sym()) : short(t.vaultAccount, 6);
    $("#tk-vault").innerHTML = simulated() ? "Local test: Solana is simulated on this machine." : some ? "In the vault's token account, " + link(scan("account", t.vaultAccount), esc(short(t.vaultAccount, 6))) + "." : "The vault's token account " + link(scan("account", t.vaultAccount), "on Solana") + ". It belongs to the vault and holds " + esc(sym()) + " only.";
    $("#tk-min").textContent = units(t.minExit) + " " + sym();
    const a = $("#tk-mint"); a.textContent = t.mint; a.href = scan("token", t.mint);
  }
  paintQuantum();
  if (layer.head.height === paintedHead) return;
  const box = $("#ly-blocks"), open = new Set($$("details[open]", box).map((d) => d.dataset.h));
  const rows = layer.blocks.slice(-10).reverse();
  box.innerHTML = rows.length ? rows.map((b) => '<details class="blk' + (paintedHead >= 0 && b.height > paintedHead ? " new" : "") + '" data-h="' + b.height + '"' + (open.has(String(b.height)) ? " open" : "") + '><summary><b>#' + b.height + '</b><span class="hash">' + esc(b.hash) + "</span><span>" + b.entries.length + (b.entries.length === 1 ? " entry" : " entries") + '</span><span class="when">' + clock(b.time) + "</span></summary><ul>" + b.entries.map((tx) => { const [k, a, t] = entryLine(tx); return '<li><span class="k">' + k + "</span><span>" + a + "</span><span>" + t + "</span></li>"; }).join("") + "</ul></details>").join("") : '<p class="empty">No block yet. The first entry seals the first block.</p>';
  paintedHead = layer.head.height;
}
async function layerFound() {
  if (!layer.on) return [];
  await refreshLayer();
  return layer.mine.map((m) => ({ ...m }));
}
// Pays from the layer balance of the open address: one entry per one-time address used, each to a fresh one-time address.
async function payInLayer(form, msg) {
  if (!state.keys || state.keys.s === undefined) throw new Error("Open your private address first, in the Receive tab: the layer pays from it.");
  say(msg, "Reading the layer…");
  await refreshLayer();
  if (form.asset === "token") {
    if (layerTokens() < form.lamports) throw new Error("Your address holds " + units(layerTokens()) + " " + sym() + " in the layer. Move more in from the Enter tab.");
    let left = form.lamports, parts = 0, last;
    for (const m of layer.mine.filter((x) => x.tokens > 0n).sort((a, b) => (a.tokens < b.tokens ? 1 : -1))) {
      if (left <= 0n) break;
      const part = m.tokens < left ? m.tokens : left;
      const pay = await Z.preparePayment(form.to, form.note);
      last = await layerSubmit(L.signTokenPay({ scalar: Z.oneTimeScalar(state.keys.s, m.tweak), to: pay.oneTimeAddress, amount: part, nonce: m.nonce, hint: pay.memo, chain: layer.chain }));
      left -= part; parts++;
    }
    await refreshLayer();
    say(msg, "Paid. " + units(form.lamports) + " " + esc(sym()) + " moved inside the layer, sealed in block #" + last.height + (parts > 1 ? ", in " + parts + " parts" : "") + ". No fee. Only the recipient can tell it is theirs.", "ok");
    return;
  }
  if (layerBalance() < form.lamports) throw new Error("Your address holds " + T.lamportsToSol(layerBalance()) + " SOL in the layer. Move more in from the Enter tab, or pay from your Solana wallet.");
  let left = form.lamports, parts = 0, last;
  for (const m of layer.mine.filter((x) => x.balance > 0n).sort((a, b) => (a.balance < b.balance ? 1 : -1))) {
    if (left <= 0n) break;
    const part = m.balance < left ? m.balance : left;
    const pay = await Z.preparePayment(form.to, form.note);
    last = await layerSubmit(L.signPay({ scalar: Z.oneTimeScalar(state.keys.s, m.tweak), to: pay.oneTimeAddress, lamports: part, nonce: m.nonce, hint: pay.memo, chain: layer.chain }));
    left -= part; parts++;
  }
  await refreshLayer();
  say(msg, "Paid. " + T.lamportsToSol(form.lamports) + " SOL moved inside the layer, sealed in block #" + last.height + (parts > 1 ? ", in " + parts + " parts" : "") + ". No fee. Only the recipient can tell it is theirs.", "ok");
}
// What a token account holds, read from the account itself on Solana: the amount is the 8 bytes after the mint and the owner.
async function tokenHeld(account) {
  const a = (await rpc("getMultipleAccounts", [[account], { commitment: "confirmed", encoding: "base64" }])).value[0];
  if (!a) return 0n;
  const raw = Uint8Array.from(atob(a.data[0]), (c) => c.charCodeAt(0));
  let n = 0n;
  for (let i = 7; i >= 0; i--) n = (n << 8n) | BigInt(raw[64 + i]);
  return n;
}
async function watchExits(exits, msg, text) {
  if (simulated()) fetch("/api/layer/tick", { method: "POST" }).catch(() => {});
  for (let i = 0; i < 45 && exits.some((x) => !x.receipt); i++) {
    await wait(i < 4 ? 1500 : 6000);
    await refreshLayer().catch(() => {});
    for (const b of layer.blocks) for (const tx of b.entries) if (tx.kind === "receipt" || tx.kind === "treceipt") { const x = exits.find((e) => e.id === tx.exit); if (x) x.receipt = tx.solana; }
  }
  if (exits.every((x) => x.receipt)) say(msg, text + " Paid on Solana: " + exits.map((x) => onSolana("tx", x.receipt, short(x.receipt, 8))).join(", ") + ".", "ok");
}
$("#en-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("#en-msg"), btn = $("#en-send");
  let lamports;
  const asToken = enterAsset() === "token", t = tok();
  try {
    if (asToken) {
      lamports = T.textToUnits($("#en-amount").value, t.decimals);
      if (lamports < BigInt(t.minExit)) throw new Error("Enter at least " + units(t.minExit) + " " + sym() + ", the least that can exit again.");
    } else {
      lamports = T.solToLamports($("#en-amount").value);
      if (lamports < L.MIN_EXIT) throw new Error("Enter at least 0.001 SOL, the least that can exit again.");
      if (lamports > 5n * T.LAMPORTS) throw new Error("Keep it small for now: 5 SOL at most per entry.");
    }
    fieldError("en-amount", "");
  } catch (err) { fieldError("en-amount", err.message); $("#en-amount").focus(); return; }
  const note = $("#en-note").value;
  if (!fieldError("en-note", te.encode(note).length > Z.NOTE_MAX ? "The note is too long. Keep it under 95 bytes." : "")) return;
  if (!state.keys) { say(msg, "Open your private address first, in the Receive tab: " + (asToken ? "the tokens are" : "the SOL is") + " credited to it."); return; }
  const shown = asToken ? units(lamports) + " " + sym() : T.lamportsToSol(lamports) + " SOL";
  btn.disabled = true;
  try {
    await layerInfo();
    const pay = await Z.preparePayment(state.keys.address, note);
    if (simulated()) {
      const r = await fetch("/api/layer/dev/enter", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: pay.oneTimeAddress, [asToken ? "amount" : "lamports"]: lamports.toString(), hint: pay.memo }) });
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error?.message || "The entry was refused.");
    } else {
      const account = await connect();
      if (!account) { say(msg, "Connect a wallet to enter. Nothing was sent."); return; }
      say(msg, "Preparing the transfer…");
      const blockhash = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value.blockhash;
      // SOL goes to the vault; the token goes from the wallet's own token account to the vault's, and the token program checks the mint.
      const move = asToken
        ? T.tokenTransferIx({ from: T.tokenAccount(account.address, t.mint), mint: t.mint, to: t.vaultAccount, authority: account.address, amount: lamports, decimals: t.decimals })
        : T.transferIx(account.address, layer.info.vault, lamports);
      const unsigned = T.wire(T.message(account.address, [move, T.memoIx(asToken ? L.tokenEnterMemo(pay.oneTimeAddress, pay.memo) : L.enterMemo(pay.oneTimeAddress, pay.memo))], blockhash));
      const sim = (await rpc("simulateTransaction", [T.toBase64(unsigned), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }])).value;
      if (sim.err) {
        const why = JSON.stringify(sim.err) + (sim.logs || []).join(" ");
        if (asToken) throw new Error(/insufficient funds|0x1\b/i.test(why) ? "Your wallet holds less " + sym() + " than that." : /InvalidAccountData|AccountNotFound|could not find|0x11|not initialized/i.test(why) ? "This wallet holds no " + sym() + " on Solana, or the vault's token account is not open yet." : "Solana would refuse this transfer: " + JSON.stringify(sim.err));
        throw new Error(/Insufficient|0x1/.test(why) ? "insufficient" : "Solana would refuse this transfer: " + JSON.stringify(sim.err));
      }
      say(msg, "Approve the transfer of " + esc(shown) + " to the vault in your wallet…");
      const f = state.wallet.features;
      if (!f["solana:signTransaction"]) throw new Error("This wallet cannot sign a transaction. Try another wallet.");
      const out = await f["solana:signTransaction"].signTransaction({ account, transaction: unsigned, chain: "solana:mainnet" });
      const signature = await rpc("sendTransaction", [T.toBase64(out[0].signedTransaction), { encoding: "base64", preflightCommitment: "confirmed" }]);
      say(msg, "<span>Sent: " + link(scan("tx", signature), short(signature, 8)) + '. The layer credits it once Solana has finalized it, about a minute.</span><div class="bar"><i></i></div>');
    }
    let block = 0;
    for (let i = 0; i < 50 && !block; i++) {
      await refreshLayer();
      const mine = layer.mine.find((m) => m.oneTimeAddress === pay.oneTimeAddress);
      if (mine) block = mine.height; else await wait(simulated() ? 600 : 5000);
    }
    if (block) { say(msg, "You are in. " + esc(shown) + " is at your address in the layer, sealed in block #" + block + ". Pay from the Pay tab; it costs nothing.", "ok"); $("#en-form").reset(); paintHints(); }
    else say(msg, "The transfer was sent, but the layer has not credited it yet. Look again in a few minutes from the Collect tab.");
  } catch (err) { say(msg, esc(explain(err)), "bad"); }
  finally { btn.disabled = false; }
});
for (const r of $$('input[name="tx-from"], input[name="tx-asset"], input[name="en-asset"]')) r.addEventListener("change", paintHints);
$("#ck-replay").addEventListener("click", async (e) => {
  const b = e.currentTarget, log = logger($("#ck-replay-log"));
  b.disabled = true;
  try {
    const info = await layerInfo();
    if (!info) throw new Error("The layer did not answer.");
    const all = [];
    let claimed;
    for (let guard = 0; guard < 500; guard++) {
      claimed = await (await fetch("/api/layer/blocks?from=" + (all.length + 1) + "&limit=200")).json();
      all.push(...claimed.blocks);
      if (all.length >= claimed.height || !claimed.blocks.length) break;
    }
    const t0 = performance.now();
    const { state: st, head } = L.replay(all, info.chain);
    const entries = all.reduce((n, x) => n + x.entries.length, 0);
    log(true, all.length + " block" + (all.length === 1 ? "" : "s") + ", " + entries + " entr" + (entries === 1 ? "y" : "ies") + ": every one follows the rules <small>" + Math.round(performance.now() - t0) + " ms</small>");
    log(head.hash === claimed.hash, "Same head as the operator claims <small>#" + head.height + " " + esc(short(head.hash, 6)) + "</small>");
    let sum = 0n, leaving = 0n;
    for (const a of st.accounts.values()) sum += a.balance;
    for (const a of st.quantum.values()) sum += a.balance;
    for (const x of st.exits.values()) leaving += x.lamports;
    log(sum === st.inside, "The balances add up to " + T.lamportsToSol(st.inside) + " SOL inside");
    let tsum = 0n, tleaving = 0n;
    for (const v of st.token.accounts.values()) tsum += v;
    for (const x of st.token.exits.values()) tleaving += x.amount;
    if (info.token) log(tsum === st.token.inside && (!st.token.mint || st.token.mint === info.token.mint), "The token balances add up to " + units(st.token.inside) + " " + esc(sym()) + " inside");
    if (simulated()) log(true, "<small>Local test: Solana is simulated on this machine, so the vault and the anchors are not checked on mainnet.</small>");
    else {
      const held = BigInt((await rpc("getBalance", [info.vault, { commitment: "confirmed" }])).value);
      log(held >= st.inside + leaving, "The vault on Solana holds " + T.lamportsToSol(held) + " SOL for " + T.lamportsToSol(st.inside + leaving) + " SOL owed <small>" + link(scan("account", info.vault), short(info.vault, 6)) + "</small>");
      if (info.token) {
        const got = await tokenHeld(info.token.vaultAccount).catch(() => null);
        if (got !== null) log(got >= st.token.inside + tleaving, "The vault's token account holds " + units(got) + " " + esc(sym()) + " for " + units(st.token.inside + tleaving) + " owed <small>" + link(scan("account", info.token.vaultAccount), short(info.token.vaultAccount, 6)) + "</small>");
        else if (st.token.inside + tleaving === 0n) log(true, "No " + esc(sym()) + " has entered yet, and none is owed");
        else log(false, "The vault's token account could not be read");
      }
      if (info.anchor) { const at = all[info.anchor.height - 1]; log(!!at && at.hash === info.anchor.hash, "Block #" + info.anchor.height + " is the one written on Solana <small>" + link(scan("tx", info.anchor.signature), short(info.anchor.signature, 6)) + "</small>"); }
    }
  } catch (err) { log(false, esc(err.message || String(err))); }
  b.disabled = false;
});
refreshLayer().catch(() => {}).finally(paintHints);
setInterval(() => { if (!document.hidden && layer.on) refreshLayer().catch(() => {}); }, 8000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshLayer().catch(() => {}); });

/* ── post-quantum addresses: SOL inside the layer that only an ML-DSA signature can move ── */
const qAccount = () => (state.q && layer.state?.quantum.get(state.q.address)) || { balance: 0n, nonce: 0 };
function paintQuantum() {
  const i = layer.info;
  if (i?.quantum && i.quantum.addresses > 0) {
    $("#qf-t").textContent = "Behind these addresses";
    $("#qf-sol").textContent = T.lamportsToSol(BigInt(i.quantum.lamports)) + " SOL";
    $("#qf-n").textContent = "On " + i.quantum.addresses + " address" + (i.quantum.addresses === 1 ? "" : "es") + ", read from the layer just now.";
  }
  const k = state.q;
  $("#q-closed").hidden = !!k;
  $("#q-open-box").hidden = !k;
  if (!k) return;
  $("#q-address").textContent = k.address;
  $("#q-secret").textContent = k.code;
  $("#q-bal").textContent = T.lamportsToSol(qAccount().balance) + " SOL behind it";
  $("#q-in-hint").textContent = !state.keys || state.keys.s === undefined ? "Open your private address in the Receive tab first: the SOL comes from it." : "Your private address holds " + T.lamportsToSol(layerBalance()) + " SOL in the layer. One of its one-time keys signs the move; after that, only the ML-DSA key can.";
  $("#q-in-send").disabled = !$("#q-saved").checked;
}
function openQuantum(k, fresh) {
  state.q = k;
  $("#q-saved").checked = !fresh;
  $("#q-more").open = fresh;
  paintQuantum();
  refreshLayer().catch(() => {});
}
$("#q-new").addEventListener("click", () => {
  openQuantum(Q.create(), true);
  say($("#q-msg"), "A new address was made in this tab. Save its recovery code now: it is the only way back to it.");
});
$("#q-form").addEventListener("submit", (e) => {
  e.preventDefault();
  try { openQuantum(Q.fromCode($("#q-code").value), false); $("#q-code").value = ""; say($("#q-msg"), "Open. This tab now holds the key of this address.", "ok"); }
  catch (err) { say($("#q-msg"), esc(err.message), "bad"); }
});
$("#q-saved").addEventListener("change", paintQuantum);
$("#q-lock").addEventListener("click", () => { state.q = null; paintQuantum(); say($("#q-msg"), "Locked. The key was forgotten by this tab."); });
$("#q-in").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("#q-msg"), btn = $("#q-in-send");
  let lamports;
  try {
    lamports = T.solToLamports($("#q-in-amount").value);
    if (lamports <= 0n) throw new Error("Enter an amount above zero.");
    fieldError("q-in-amount", "");
  } catch (err) { fieldError("q-in-amount", err.message); $("#q-in-amount").focus(); return; }
  if (!state.keys || state.keys.s === undefined) { say(msg, "Open your private address first, in the Receive tab: the SOL comes from it."); return; }
  btn.disabled = true;
  try {
    say(msg, "Reading the layer…");
    await refreshLayer();
    if (layerBalance() < lamports) throw new Error("Your private address holds " + T.lamportsToSol(layerBalance()) + " SOL in the layer. Move more in from the Enter tab.");
    let left = lamports, last;
    for (const m of layer.mine.filter((x) => x.balance > 0n).sort((a, b) => (a.balance < b.balance ? 1 : -1))) {
      if (left <= 0n) break;
      const part = m.balance < left ? m.balance : left;
      last = await layerSubmit(L.signLock({ scalar: Z.oneTimeScalar(state.keys.s, m.tweak), to: state.q.address, lamports: part, nonce: m.nonce, chain: layer.chain }));
      left -= part;
    }
    await refreshLayer();
    say(msg, T.lamportsToSol(lamports) + " SOL is now behind your post-quantum address, sealed in block #" + last.height + ". From here only its ML-DSA key can move it.", "ok");
    $("#q-in").reset();
  } catch (err) { say(msg, esc(explain(err)), "bad"); }
  finally { paintQuantum(); }
});
$("#q-out").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("#q-msg"), btn = $("#q-send"), to = $("#q-to").value.trim();
  let kind = "", lamports = 0n, ok = true;
  if (Q.isAddress(to)) kind = "quantum";
  else { try { Z.decodeAddress(to); kind = "private"; } catch { try { T.toKey(to); kind = "solana"; } catch {} } }
  ok = fieldError("q-to", !kind ? "Paste a post-quantum address (zcq1…), a private address (zcc1…) or a Solana address." : to === state.q.address ? "This is the address you are sending from." : "");
  try {
    lamports = T.solToLamports($("#q-amount").value);
    if (lamports <= 0n) throw new Error("Enter an amount above zero.");
    if (kind === "solana" && lamports < L.MIN_EXIT) throw new Error("An exit must be at least 0.001 SOL.");
    fieldError("q-amount", "");
  } catch (err) { ok = fieldError("q-amount", err.message) && ok; }
  if (!ok) { ($('[aria-invalid="true"]', $("#q-out")) || btn).focus(); return; }
  btn.disabled = true;
  try {
    say(msg, "Reading the layer…");
    await refreshLayer();
    const a = qAccount();
    if (a.balance < lamports) throw new Error("This address holds " + T.lamportsToSol(a.balance) + " SOL.");
    say(msg, "Signing with ML-DSA-65…");
    await wait(30);
    if (kind === "solana") {
      const out = await layerSubmit(L.signQuantumExit({ keys: state.q, solanaTo: Z.base58.encode(T.toKey(to)), lamports, nonce: a.nonce, chain: layer.chain }));
      const text = "Exit signed with ML-DSA-65: " + T.lamportsToSol(lamports - L.EXIT_FEE) + " SOL on its way to Solana.";
      say(msg, "<span>" + text + " Sealed in block #" + out.height + '; the vault pays it within about a minute.</span><div class="bar"><i></i></div>');
      $("#q-out").reset(); paintQuantum();
      await watchExits([{ id: out.id, height: out.height }], msg, text);
    } else {
      let dest = to, hint = "";
      if (kind === "private") { const p = await Z.preparePayment(to); dest = p.oneTimeAddress; hint = p.memo; }
      const out = await layerSubmit(L.signQuantumPay({ keys: state.q, to: dest, lamports, nonce: a.nonce, hint, chain: layer.chain }));
      await refreshLayer();
      say(msg, "Sent. " + T.lamportsToSol(lamports) + " SOL moved inside the layer under an ML-DSA signature, sealed in block #" + out.height + ". No fee.", "ok");
      $("#q-out").reset();
    }
  } catch (err) { say(msg, esc(explain(err)), "bad"); }
  finally { btn.disabled = false; paintQuantum(); }
});
$("#ck-quantum").addEventListener("click", async (e) => {
  const b = e.currentTarget, log = logger($("#ck-quantum-log"));
  b.disabled = true;
  await wait(20);
  try {
    let t = performance.now();
    const me = Q.create(), other = Q.create();
    log(true, "Made two ML-DSA-65 keys <small>" + Math.round(performance.now() - t) + " ms · public key " + me.publicKey.length.toLocaleString("en-US") + " bytes</small>");
    log(Q.fromCode(me.code).address === me.address, "The address is the hash of the key, and the recovery code rebuilds it <small>" + esc(short(me.address, 8)) + "</small>");
    // A small ledger kept in this tab, run by the same rules as the layer: an entry, then SOL goes behind the address.
    const chain = layer.info?.chain || L.chainOf(Z.REGISTRY_ADDRESS), st = L.newState();
    const user = Z.randomKeys(), p = await Z.preparePayment(user.address), hit = await Z.readPayment(p.memo, user), scalar = Z.oneTimeScalar(user.s, hit.tweak);
    L.apply(st, { kind: "enter", solana: Z.base58.encode(crypto.getRandomValues(new Uint8Array(64))), to: p.oneTimeAddress, lamports: "50000000", hint: p.memo }, chain);
    L.apply(st, L.signLock({ scalar, to: me.address, lamports: 50_000_000n, nonce: 0, chain }), chain);
    log(st.quantum.get(me.address).balance === 50_000_000n, "On a test ledger in this tab, 0.05 SOL went behind that address");
    t = performance.now();
    const pay = L.signQuantumPay({ keys: me, to: other.address, lamports: 20_000_000n, nonce: 0, chain });
    const ms = Math.round(performance.now() - t), raw = Uint8Array.from(atob(pay.sig), (c) => c.charCodeAt(0));
    L.apply(st, pay, chain);
    log(st.quantum.get(other.address).balance === 20_000_000n, "It signed a payment and the rules took it <small>signature " + raw.length.toLocaleString("en-US") + " bytes · " + ms + " ms</small>");
    const refused = (tx) => { try { L.apply(st, tx, chain); return ""; } catch (x) { return x.code; } };
    const next = L.signQuantumPay({ keys: me, to: other.address, lamports: 1000n, nonce: 1, chain });
    const bent = Uint8Array.from(atob(next.sig), (c) => c.charCodeAt(0)); bent[40] ^= 1;
    log(refused({ ...next, sig: btoa(String.fromCharCode(...bent)) }) === "bad-signature", "With one bit of the signature flipped, the rules refuse it");
    log(refused({ ...next, lamports: "30000000" }) === "bad-signature", "With the amount changed after signing, they refuse it");
    log(refused(L.signQuantumPay({ keys: { ...other, address: me.address }, to: other.address, lamports: 1000n, nonce: 1, chain })) === "bad-signature", "Another ML-DSA key cannot sign for this address");
    log(refused({ ...L.signPay({ scalar, to: p.oneTimeAddress, lamports: 1000n, nonce: 1, chain }), from: me.address }) === "bad-address", "The ed25519 key that moved the SOL in cannot move it out");
    log(st.quantum.get(me.address).balance === 30_000_000n, "<small>The address still holds 0.03 SOL on the test ledger. Nothing was sent anywhere.</small>");
  } catch (err) { log(false, esc(err.message || String(err))); }
  b.disabled = false;
});
paintQuantum();

/* ── the layer's RPC: every button sends a real call and shows the answer as it came ── */
const RPC_URL = location.origin + "/rpc";
const rpcArgs = {
  zcc_getBlock: () => ["latest"],
  zcc_getBlocks: () => [1, 2],
  zcc_getBalance: () => [layer.blocks[0]?.entries[0]?.to || Z.base58.encode(Z.publicOf(Z.randomKeys().s))],
  zcc_getNonce: () => [layer.blocks[0]?.entries[0]?.to || Z.base58.encode(Z.publicOf(Z.randomKeys().s))],
  zcc_estimateExit: () => ["10000000"],
  zcc_readAddress: () => [state.keys?.address || Z.randomKeys().address],
};
let rpcSeq = 0;
async function rpcRun(method, about) {
  const params = (rpcArgs[method] || (() => []))(), body = JSON.stringify({ jsonrpc: "2.0", id: ++rpcSeq, method, params });
  for (const b of $$("#rpc-m button")) b.setAttribute("aria-pressed", b.dataset.m === method);
  $("#rpc-about").textContent = about;
  $("#rpc-req").textContent = "curl -s " + RPC_URL + " \\\n  -H 'content-type: application/json' \\\n  -d '" + body + "'";
  $("#rpc-status").textContent = "Asking…";
  const mine = rpcSeq, t0 = performance.now();
  try {
    const r = await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body });
    const text = await r.text();
    if (mine !== rpcSeq) return;
    let shown = text;
    try { shown = JSON.stringify(JSON.parse(text), null, 2); } catch {}
    $("#rpc-res").textContent = shown.length > 9000 ? shown.slice(0, 9000) + "\n… (cut here; the full answer is longer)" : shown;
    $("#rpc-res").scrollTop = 0;
    $("#rpc-status").textContent = r.status + " · " + Math.round(performance.now() - t0) + " ms · " + new Blob([text]).size.toLocaleString("en-US") + " bytes";
  } catch { if (mine === rpcSeq) { $("#rpc-res").textContent = ""; $("#rpc-status").textContent = "The RPC did not answer. Try again."; } }
}
async function rpcSetup() {
  $("#rpc-url").textContent = RPC_URL;
  let list;
  try { list = (await (await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "zcc_methods", params: [] }) })).json()).result; } catch { return; }
  if (!Array.isArray(list)) return;
  // A method that needs something signed, or a transaction of yours, is listed in the docs and not offered as a button.
  const tryable = list.filter((m) => m.name !== "zcc_sendEntry" && m.name !== "zcc_getPayment");
  $("#rpc-m").innerHTML = tryable.map((m) => '<button type="button" aria-pressed="false" data-m="' + esc(m.name) + '">' + esc(m.name) + "</button>").join("");
  $("#rpc-count").textContent = list.length + " methods.";
  const about = new Map(list.map((m) => [m.name, m.about]));
  $("#rpc-m").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) rpcRun(b.dataset.m, about.get(b.dataset.m)); });
  // the first call leaves when the section comes on screen
  const io = new IntersectionObserver((seen) => { if (seen.some((s) => s.isIntersecting)) { io.disconnect(); rpcRun("zcc_getLayer", about.get("zcc_getLayer")); } }, { rootMargin: "0px 0px -20% 0px" });
  io.observe($("#rpc"));
}
if (layer.on) rpcSetup(); else addEventListener("zcc-layer-on", rpcSetup, { once: true });

/* ── facts, links, menu ── */
$("#f-reg").textContent = Z.REGISTRY_ADDRESS;
$("#f-reg").href = scan("account", Z.REGISTRY_ADDRESS);
$("#f-src").innerHTML = 'The engine is one file, and the method is written down. ' + '<a href="docs.html">Read the docs</a>';
fetch("/api/feed?limit=1000").then((r) => r.json()).then(async (j) => {
  if (j.payments?.length) { $("#f-count").textContent = j.payments.length + (j.next ? "+" : ""); return; }
  // Nothing in the registry yet: show what was read instead of a bare zero.
  const slot = await rpc("getSlot", [{ commitment: "confirmed" }]);
  $("#f-count-t").textContent = "Solana mainnet";
  $("#f-count").textContent = "slot " + Number(slot).toLocaleString("en-US");
  $("#f-count-s").textContent = "Read through this site's relay, just now.";
}).catch(() => { $("#f-count").textContent = "not readable right now"; });
fetch("links.json").then((r) => r.json()).then((l) => {
  for (const a of $$('[data-link="x"]')) { if (l.x) { a.href = l.x; a.target = "_blank"; a.rel = "noopener"; } else a.addEventListener("click", (e) => e.preventDefault()); }
  for (const a of $$('[data-link="github"]')) { a.href = l.github || "docs.html"; if (l.github) { a.target = "_blank"; a.rel = "noopener"; } }
  if (l.ca) {
    const b = $(".ca"); b.hidden = false; $("span", b).textContent = short(l.ca, 4);
    b.addEventListener("click", async () => { try { await navigator.clipboard.writeText(l.ca); $("span", b).textContent = "copied"; setTimeout(() => ($("span", b).textContent = short(l.ca, 4)), 1400); } catch {} });
  }
}).catch(() => {});
const menu = $(".menu");
menu?.addEventListener("click", () => { const open = $("#links").classList.toggle("open"); menu.setAttribute("aria-expanded", open); });
for (const a of $$("#links a")) a.addEventListener("click", () => { $("#links").classList.remove("open"); menu?.setAttribute("aria-expanded", "false"); });
// The launchpad's link and section show where there is a launchpad.
fetch("/api/pad").then((r) => (r.ok ? r.json() : null)).then((p) => {
  const on = !!p && !!p.mode && p.mode !== "closed";
  document.documentElement.dataset.pad = on ? "on" : "off";
  try { localStorage.setItem("zcc.pad", on ? "on" : "off"); } catch {}
}).catch(() => {});
paintWallet();
paintKeys();
fromPayLink();
