// Zcash Classic · the layer. Its rules, and nothing else: no network, no storage.
// The same code runs for the operator and in the page, so anyone can replay every block.
//
// The layer is a ledger of one-time addresses. SOL enters from Solana, moves between
// one-time addresses at no cost, and exits back to Solana. Four kinds of entries:
//     enter     SOL arrived in the vault on Solana; the same amount appears in the layer
//     pay       a one-time address pays another (signed by its key)
//     exit      a one-time address asks for its SOL back on Solana (signed by its key)
//     receipt   the Solana transaction that paid an exit
// and three more for post-quantum addresses (zcq1…, see quantum.mjs), which only an ML-DSA signature can move:
//     lock      a one-time address moves SOL to a post-quantum address (signed by the one-time key)
//     qpay      a post-quantum address pays another one, or a one-time address (signed with ML-DSA)
//     qexit     a post-quantum address asks for its SOL back on Solana (signed with ML-DSA)
import { sha256 } from "@noble/hashes/sha2";
import { base58, base64 } from "@scure/base";
import { concat, signWithScalar, publicOf, verify, MEMO_PREFIX } from "./stealth.mjs";
import * as Q from "./quantum.mjs";
// and four for the layer's token, which moves between the same one-time addresses as SOL does:
//     tenter    tokens arrived in the vault's token account on Solana; the same amount appears in the layer
//     tpay      a one-time address pays another in tokens (signed by its key)
//     texit     a one-time address asks for its tokens back on Solana (signed by its key)
//     treceipt  the Solana transaction that paid a token exit

const te = new TextEncoder();
export const ENTER_PREFIX = "zcd:1:"; // memo of a Solana transfer into the vault
export const EXIT_PREFIX = "zcw:1:"; // memo of the Solana transfer that pays an exit
export const ANCHOR_PREFIX = "zcb:1:"; // memo that writes a block hash on Solana
export const TOKEN_ENTER_PREFIX = "zct:1:"; // memo of a Solana token transfer into the vault's token account
export const MIN_TOKEN_EXIT = 1_000_000_000n; // in the token's smallest unit: each exit costs the operator a Solana fee
export const EXIT_FEE = 5000n; // the Solana network fee of the exit transfer, in lamports
export const MIN_EXIT = 1_000_000n; // 0.001 SOL: what is left must be able to open a new Solana address
export const MAX_U64 = (1n << 64n) - 1n;
const HINT_MAX = 240;
const KINDS = { enter: 1, pay: 2, exit: 3, receipt: 4, lock: 5, qpay: 6, qexit: 7, tenter: 8, tpay: 9, texit: 10, treceipt: 11 };

export class LayerError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const bad = (code, message) => { throw new LayerError(code, message); };
const tagged = (label, ...parts) => sha256(concat(te.encode("zcash-classic/layer/" + label + "/v1\0"), ...parts));
function u64(n) {
  let x = BigInt(n);
  if (x < 0n || x > MAX_U64) bad("bad-number", "A number is out of range.");
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
}
function key32(text, what) {
  let raw;
  try { raw = base58.decode(String(text)); } catch { bad("bad-address", what + " is not an address."); }
  if (raw.length !== 32) bad("bad-address", what + " is not an address.");
  return raw;
}
function sig64(text, what) {
  let raw;
  try { raw = base58.decode(String(text)); } catch { bad("bad-signature", what + " is not a signature."); }
  if (raw.length !== 64) bad("bad-signature", what + " is not a signature.");
  return raw;
}
function amount(text) {
  if (typeof text !== "string" || !/^[1-9]\d{0,19}$/.test(text)) bad("bad-amount", "The amount must be a whole number of lamports, above zero.");
  const x = BigInt(text);
  if (x > MAX_U64) bad("bad-amount", "The amount is too large.");
  return x;
}
function hintBytes(hint) {
  if (hint === undefined || hint === "") return new Uint8Array(0);
  if (typeof hint !== "string" || hint.length > HINT_MAX || !/^zcc:1:[A-Za-z0-9_-]+$/.test(hint)) bad("bad-hint", "The hint is not a payment hint.");
  return te.encode(hint);
}
const withLen = (bytes) => concat(Uint8Array.of(bytes.length & 0xff, bytes.length >> 8), bytes);
// A post-quantum address, as the 32 bytes it stands for.
function qkey(text, what) {
  try { return Q.decodeAddress(text); } catch { return bad("bad-address", what + " is not a post-quantum address."); }
}
function bytesOf(text, length, what) {
  let raw;
  try { raw = base64.decode(String(text)); } catch { bad("bad-signature", what + " cannot be read."); }
  if (raw.length !== length) bad("bad-signature", what + " has the wrong length.");
  return raw;
}
const quantum = (tx) => tx.kind === "qpay" || tx.kind === "qexit";

// The layer's name: it is tied to the vault address, so an entry signed for one layer means nothing in another.
export function chainOf(vaultAddress) {
  return base58.encode(tagged("genesis", key32(vaultAddress, "The vault")));
}

/* ── entries ──────────────────────────────────────────────────────────── */

// The bytes of an entry, without its signature. This is what gets signed and hashed.
export function body(tx) {
  if (!tx || typeof tx !== "object") bad("bad-entry", "An entry is expected.");
  switch (tx.kind) {
    case "enter": return concat(Uint8Array.of(KINDS.enter), sig64(tx.solana, "The Solana transaction"), key32(tx.to, "The destination"), u64(amount(tx.lamports)), withLen(hintBytes(tx.hint)));
    case "pay": return concat(Uint8Array.of(KINDS.pay), key32(tx.from, "The source"), key32(tx.to, "The destination"), u64(amount(tx.lamports)), u64(nonceOf(tx)), withLen(hintBytes(tx.hint)));
    case "exit": return concat(Uint8Array.of(KINDS.exit), key32(tx.from, "The source"), key32(tx.solanaTo, "The Solana address"), u64(amount(tx.lamports)), u64(nonceOf(tx)));
    case "receipt": return concat(Uint8Array.of(KINDS.receipt), key32(tx.exit, "The exit"), sig64(tx.solana, "The Solana transaction"));
    case "lock": return concat(Uint8Array.of(KINDS.lock), key32(tx.from, "The source"), qkey(tx.to, "The destination"), u64(amount(tx.lamports)), u64(nonceOf(tx)));
    // A post-quantum address pays either another one (to: zcq1…) or a one-time address (to: a Solana-style address, with its hint).
    case "qpay": return Q.isAddress(tx.to)
      ? concat(Uint8Array.of(KINDS.qpay), qkey(tx.from, "The source"), Uint8Array.of(1), qkey(tx.to, "The destination"), u64(amount(tx.lamports)), u64(nonceOf(tx)), withLen(new Uint8Array(0)))
      : concat(Uint8Array.of(KINDS.qpay), qkey(tx.from, "The source"), Uint8Array.of(0), key32(tx.to, "The destination"), u64(amount(tx.lamports)), u64(nonceOf(tx)), withLen(hintBytes(tx.hint)));
    case "qexit": return concat(Uint8Array.of(KINDS.qexit), qkey(tx.from, "The source"), key32(tx.solanaTo, "The Solana address"), u64(amount(tx.lamports)), u64(nonceOf(tx)));
    case "tenter": return concat(Uint8Array.of(KINDS.tenter), sig64(tx.solana, "The Solana transaction"), key32(tx.mint, "The token"), key32(tx.to, "The destination"), u64(amount(tx.amount)), withLen(hintBytes(tx.hint)));
    case "tpay": return concat(Uint8Array.of(KINDS.tpay), key32(tx.from, "The source"), key32(tx.to, "The destination"), u64(amount(tx.amount)), u64(nonceOf(tx)), withLen(hintBytes(tx.hint)));
    case "texit": return concat(Uint8Array.of(KINDS.texit), key32(tx.from, "The source"), key32(tx.solanaTo, "The Solana address"), u64(amount(tx.amount)), u64(nonceOf(tx)));
    case "treceipt": return concat(Uint8Array.of(KINDS.treceipt), key32(tx.exit, "The exit"), sig64(tx.solana, "The Solana transaction"));
    default: return bad("bad-entry", "Unknown kind of entry.");
  }
}
function nonceOf(tx) {
  if (!Number.isSafeInteger(tx.nonce) || tx.nonce < 0) bad("bad-nonce", "The counter must be a whole number.");
  return tx.nonce;
}
const signed = (tx) => tx.kind === "pay" || tx.kind === "exit" || tx.kind === "lock" || tx.kind === "tpay" || tx.kind === "texit";
export function idOf(tx) {
  if (quantum(tx)) return base58.encode(tagged("entry", body(tx), sha256(bytesOf(tx.pub, Q.PUBLIC_KEY_BYTES, "The public key")), sha256(bytesOf(tx.sig, Q.SIGNATURE_BYTES, "The signature"))));
  return base58.encode(tagged("entry", body(tx), signed(tx) ? sig64(tx.sig, "The signature") : new Uint8Array(0)));
}
const signBytes = (chain, tx) => concat(te.encode("zcash-classic/layer/sign/v1\0"), key32(chain, "The layer"), body(tx));

// Made in the page, with the key of a one-time address.
export function signPay({ scalar, to, lamports, nonce, hint = "", chain }) {
  const tx = { kind: "pay", from: base58.encode(publicOf(scalar)), to, lamports: String(lamports), nonce, hint };
  return { ...tx, sig: base58.encode(signWithScalar(signBytes(chain, tx), scalar)) };
}
export function signExit({ scalar, solanaTo, lamports, nonce, chain }) {
  const tx = { kind: "exit", from: base58.encode(publicOf(scalar)), solanaTo, lamports: String(lamports), nonce };
  return { ...tx, sig: base58.encode(signWithScalar(signBytes(chain, tx), scalar)) };
}
// A one-time address moves SOL behind a post-quantum address.
export function signLock({ scalar, to, lamports, nonce, chain }) {
  const tx = { kind: "lock", from: base58.encode(publicOf(scalar)), to, lamports: String(lamports), nonce };
  return { ...tx, sig: base58.encode(signWithScalar(signBytes(chain, tx), scalar)) };
}
// Made in the page with the ML-DSA key of a post-quantum address. The public key travels with the entry:
// the address is only its hash, so the key is shown the first time it signs and every time after.
function signQuantum(tx, keys, chain) {
  return { ...tx, pub: base64.encode(keys.publicKey), sig: base64.encode(Q.sign(signBytes(chain, tx), keys.secretKey)) };
}
export function signQuantumPay({ keys, to, lamports, nonce, hint = "", chain }) {
  return signQuantum({ kind: "qpay", from: keys.address, to, lamports: String(lamports), nonce, ...(Q.isAddress(to) ? {} : { hint }) }, keys, chain);
}
export function signQuantumExit({ keys, solanaTo, lamports, nonce, chain }) {
  return signQuantum({ kind: "qexit", from: keys.address, solanaTo, lamports: String(lamports), nonce }, keys, chain);
}
// The same two moves, in the layer's token.
export function signTokenPay({ scalar, to, amount, nonce, hint = "", chain }) {
  const tx = { kind: "tpay", from: base58.encode(publicOf(scalar)), to, amount: String(amount), nonce, hint };
  return { ...tx, sig: base58.encode(signWithScalar(signBytes(chain, tx), scalar)) };
}
export function signTokenExit({ scalar, solanaTo, amount, nonce, chain }) {
  const tx = { kind: "texit", from: base58.encode(publicOf(scalar)), solanaTo, amount: String(amount), nonce };
  return { ...tx, sig: base58.encode(signWithScalar(signBytes(chain, tx), scalar)) };
}
export function tokenEnterMemo(to, hint = "") {
  key32(to, "The destination"); hintBytes(hint);
  return TOKEN_ENTER_PREFIX + to + (hint ? ":" + hint.slice(MEMO_PREFIX.length) : "");
}
export function readTokenEnterMemo(text) {
  const m = /zct:1:([1-9A-HJ-NP-Za-km-z]{32,44})(?::([A-Za-z0-9_-]{20,230}))?/.exec(typeof text === "string" ? text : "");
  if (!m) return null;
  try { key32(m[1], "to"); } catch { return null; }
  return { to: m[1], hint: m[2] ? MEMO_PREFIX + m[2] : "" };
}
// The memo of the Solana transfer that enters the layer: which one-time address to credit, and the hint to find it.
export function enterMemo(to, hint = "") {
  key32(to, "The destination"); hintBytes(hint);
  return ENTER_PREFIX + to + (hint ? ":" + hint.slice(MEMO_PREFIX.length) : "");
}
export function readEnterMemo(text) {
  const m = /zcd:1:([1-9A-HJ-NP-Za-km-z]{32,44})(?::([A-Za-z0-9_-]{20,230}))?/.exec(typeof text === "string" ? text : "");
  if (!m) return null;
  try { key32(m[1], "to"); } catch { return null; }
  return { to: m[1], hint: m[2] ? MEMO_PREFIX + m[2] : "" };
}

/* ── state ────────────────────────────────────────────────────────────── */

export function newState() {
  // token: one token per layer. Its mint is fixed by the first token entry; until then there is none.
  return { accounts: new Map(), quantum: new Map(), inside: 0n, exits: new Map(), entered: new Set(), token: { mint: "", inside: 0n, accounts: new Map(), exits: new Map(), entered: new Set() } };
}
const qaccount = (state, address) => state.quantum.get(address) || { balance: 0n, nonce: 0 };
const account = (state, address) => state.accounts.get(address) || { balance: 0n, nonce: 0 };

// Applies one entry or throws. Nothing is changed when it throws.
export function apply(state, tx, chain) {
  const id = idOf(tx); // also checks the shape of every field
  if (tx.kind === "enter") {
    if (state.entered.has(tx.solana)) bad("already-entered", "This Solana transfer was already counted.");
    const to = account(state, tx.to), value = amount(tx.lamports);
    if (state.inside + value > MAX_U64) bad("bad-amount", "The amount is too large.");
    state.entered.add(tx.solana);
    state.accounts.set(tx.to, { balance: to.balance + value, nonce: to.nonce });
    state.inside += value;
    return id;
  }
  if (tx.kind === "receipt") {
    if (!state.exits.has(tx.exit)) bad("unknown-exit", "This receipt names no pending exit.");
    state.exits.delete(tx.exit);
    return id;
  }
  if (tx.kind === "tenter" || tx.kind === "tpay" || tx.kind === "texit" || tx.kind === "treceipt") return applyToken(state, tx, chain, id);
  if (quantum(tx)) {
    // The key shown must be the one the address is the hash of, and its ML-DSA signature must cover this entry.
    const pub = bytesOf(tx.pub, Q.PUBLIC_KEY_BYTES, "The public key"), value = amount(tx.lamports);
    if (Q.encodeAddress(Q.idOf(pub)) !== tx.from) bad("bad-signature", "This public key is not the one behind this address.");
    if (!Q.verify(bytesOf(tx.sig, Q.SIGNATURE_BYTES, "The signature"), signBytes(chain, tx), pub)) bad("bad-signature", "The signature does not match this entry.");
    const from = qaccount(state, tx.from);
    if (tx.nonce !== from.nonce) bad("bad-nonce", "The counter of this address is " + from.nonce + ", not " + tx.nonce + ".");
    if (from.balance < value) bad("not-enough", "This address holds less than that.");
    if (tx.kind === "qpay") {
      if (tx.to === tx.from) bad("same-address", "An address cannot pay itself.");
      state.quantum.set(tx.from, { balance: from.balance - value, nonce: from.nonce + 1 });
      if (Q.isAddress(tx.to)) { const to = qaccount(state, tx.to); state.quantum.set(tx.to, { balance: to.balance + value, nonce: to.nonce }); }
      else { const to = account(state, tx.to); state.accounts.set(tx.to, { balance: to.balance + value, nonce: to.nonce }); }
      return id;
    }
    if (value < MIN_EXIT) bad("too-small", "An exit must be at least 0.001 SOL.");
    state.quantum.set(tx.from, { balance: from.balance - value, nonce: from.nonce + 1 });
    state.inside -= value;
    state.exits.set(id, { to: tx.solanaTo, lamports: value });
    return id;
  }
  const from = account(state, tx.from), value = amount(tx.lamports);
  if (!verify(sig64(tx.sig, "The signature"), signBytes(chain, tx), key32(tx.from, "The source"))) bad("bad-signature", "The signature does not match this entry.");
  if (tx.nonce !== from.nonce) bad("bad-nonce", "The counter of this address is " + from.nonce + ", not " + tx.nonce + ".");
  if (from.balance < value) bad("not-enough", "This address holds less than that.");
  if (tx.kind === "lock") {
    const to = qaccount(state, tx.to);
    state.accounts.set(tx.from, { balance: from.balance - value, nonce: from.nonce + 1 });
    state.quantum.set(tx.to, { balance: to.balance + value, nonce: to.nonce });
    return id;
  }
  if (tx.kind === "pay") {
    if (tx.to === tx.from) bad("same-address", "An address cannot pay itself.");
    const to = account(state, tx.to);
    state.accounts.set(tx.from, { balance: from.balance - value, nonce: from.nonce + 1 });
    state.accounts.set(tx.to, { balance: to.balance + value, nonce: to.nonce });
    return id;
  }
  if (value < MIN_EXIT) bad("too-small", "An exit must be at least 0.001 SOL.");
  state.accounts.set(tx.from, { balance: from.balance - value, nonce: from.nonce + 1 });
  state.inside -= value;
  state.exits.set(id, { to: tx.solanaTo, lamports: value });
  return id;
}

// The layer's token. Same shape as SOL: it enters from Solana, moves between one-time addresses, exits to Solana.
// An address signs its token entries with the same counter as its SOL entries.
function applyToken(state, tx, chain, id) {
  const t = state.token, held = (a) => t.accounts.get(a) || 0n;
  if (tx.kind === "tenter") {
    if (t.mint && tx.mint !== t.mint) bad("other-token", "This layer carries one token, and it is not this one.");
    if (t.entered.has(tx.solana)) bad("already-entered", "This Solana transfer was already counted.");
    const value = amount(tx.amount);
    if (t.inside + value > MAX_U64) bad("bad-amount", "The amount is too large.");
    t.mint = tx.mint; t.entered.add(tx.solana);
    t.accounts.set(tx.to, held(tx.to) + value);
    t.inside += value;
    return id;
  }
  if (tx.kind === "treceipt") {
    if (!t.exits.has(tx.exit)) bad("unknown-exit", "This receipt names no pending exit.");
    t.exits.delete(tx.exit);
    return id;
  }
  const from = account(state, tx.from), value = amount(tx.amount);
  if (!verify(sig64(tx.sig, "The signature"), signBytes(chain, tx), key32(tx.from, "The source"))) bad("bad-signature", "The signature does not match this entry.");
  if (tx.nonce !== from.nonce) bad("bad-nonce", "The counter of this address is " + from.nonce + ", not " + tx.nonce + ".");
  if (held(tx.from) < value) bad("not-enough", "This address holds fewer tokens than that.");
  if (tx.kind === "tpay") {
    if (tx.to === tx.from) bad("same-address", "An address cannot pay itself.");
    state.accounts.set(tx.from, { balance: from.balance, nonce: from.nonce + 1 });
    t.accounts.set(tx.from, held(tx.from) - value);
    t.accounts.set(tx.to, held(tx.to) + value);
    return id;
  }
  if (value < MIN_TOKEN_EXIT) bad("too-small", "A token exit must be at least " + MIN_TOKEN_EXIT + " units.");
  state.accounts.set(tx.from, { balance: from.balance, nonce: from.nonce + 1 });
  t.accounts.set(tx.from, held(tx.from) - value);
  t.inside -= value;
  t.exits.set(id, { to: tx.solanaTo, amount: value });
  return id;
}

// One hash for everything the layer holds: balances, counters, exits not paid yet.
export function stateRoot(state) {
  const rows = [...state.accounts].map(([a, v]) => concat(base58.decode(a), u64(v.balance), u64(v.nonce))).sort(compare);
  const exits = [...state.exits].map(([id, e]) => concat(base58.decode(id), base58.decode(e.to), u64(e.lamports))).sort(compare);
  // Post-quantum addresses are added to the hash only once one exists, so every earlier block keeps its state hash.
  const q = [...state.quantum].map(([a, v]) => concat(Q.decodeAddress(a), u64(v.balance), u64(v.nonce))).sort(compare);
  const more = q.length ? [te.encode("quantum"), u64(q.length), ...q] : [];
  // The token is added the same way, once the layer holds one.
  const t = state.token;
  const trows = [...t.accounts].map(([a, v]) => concat(base58.decode(a), u64(v))).sort(compare);
  const texits = [...t.exits].map(([id, e]) => concat(base58.decode(id), base58.decode(e.to), u64(e.amount))).sort(compare);
  const tmore = t.mint ? [te.encode("token"), base58.decode(t.mint), u64(t.inside), u64(trows.length), ...trows, u64(texits.length), ...texits] : [];
  return base58.encode(tagged("state", u64(state.inside), u64(rows.length), ...rows, u64(exits.length), ...exits, ...more, ...tmore));
}
function compare(a, b) {
  for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/* ── blocks ───────────────────────────────────────────────────────────── */

export function blockHash(chain, block) {
  const ids = block.entries.map((tx) => base58.decode(idOf(tx)));
  return base58.encode(tagged("block", key32(chain, "The layer"), u64(block.height), key32(block.prev, "The previous block"), u64(block.time), tagged("entries", ...ids), key32(block.state, "The state")));
}
// The operator's side: apply the entries on top of `head` and seal the block.
export function seal(state, head, entries, time, chain) {
  if (!entries.length) bad("empty-block", "A block needs at least one entry.");
  for (const tx of entries) apply(state, tx, chain);
  const block = { height: head.height + 1, prev: head.hash, time, entries, state: stateRoot(state) };
  return { ...block, hash: blockHash(chain, block) };
}
// Everyone else's side: check a block against the rules, and move the state forward.
export function accept(state, head, block, chain) {
  if (!block || block.height !== head.height + 1) bad("bad-height", "Block " + (head.height + 1) + " was expected.");
  if (block.prev !== head.hash) bad("bad-link", "Block " + block.height + " does not follow the previous block.");
  if (!Array.isArray(block.entries) || !block.entries.length) bad("empty-block", "Block " + block.height + " is empty.");
  if (!Number.isSafeInteger(block.time) || block.time < (head.time || 0)) bad("bad-time", "Block " + block.height + " goes back in time.");
  for (const tx of block.entries) apply(state, tx, chain);
  if (stateRoot(state) !== block.state) bad("bad-state", "Block " + block.height + " claims a state its entries do not produce.");
  if (blockHash(chain, block) !== block.hash) bad("bad-hash", "Block " + block.height + " has the wrong hash.");
  return { height: block.height, hash: block.hash, time: block.time };
}
export const startOf = (chain) => ({ height: 0, hash: chain, time: 0 });
export function replay(blocks, chain) {
  const state = newState();
  let head = startOf(chain);
  for (const b of blocks) head = accept(state, head, b, chain);
  return { state, head };
}

/* ── keeping the state between two runs ───────────────────────────────── */

export function exportState(state) {
  return {
    inside: state.inside.toString(),
    accounts: Object.fromEntries([...state.accounts].map(([a, v]) => [a, [v.balance.toString(), v.nonce]])),
    ...(state.quantum.size ? { quantum: Object.fromEntries([...state.quantum].map(([a, v]) => [a, [v.balance.toString(), v.nonce]])) } : {}),
    exits: Object.fromEntries([...state.exits].map(([id, e]) => [id, [e.to, e.lamports.toString()]])),
    entered: [...state.entered],
    ...(state.token.mint ? { token: { mint: state.token.mint, inside: state.token.inside.toString(), accounts: Object.fromEntries([...state.token.accounts].map(([a, v]) => [a, v.toString()])), exits: Object.fromEntries([...state.token.exits].map(([id, e]) => [id, [e.to, e.amount.toString()]])), entered: [...state.token.entered] } } : {}),
  };
}
export function importState(json) {
  const state = newState();
  state.inside = BigInt(json.inside || "0");
  for (const [a, v] of Object.entries(json.accounts || {})) state.accounts.set(a, { balance: BigInt(v[0]), nonce: v[1] });
  for (const [a, v] of Object.entries(json.quantum || {})) state.quantum.set(a, { balance: BigInt(v[0]), nonce: v[1] });
  for (const [id, e] of Object.entries(json.exits || {})) state.exits.set(id, { to: e[0], lamports: BigInt(e[1]) });
  for (const s of json.entered || []) state.entered.add(s);
  if (json.token) {
    const t = state.token;
    t.mint = json.token.mint; t.inside = BigInt(json.token.inside || "0");
    for (const [a, v] of Object.entries(json.token.accounts || {})) t.accounts.set(a, BigInt(v));
    for (const [id, e] of Object.entries(json.token.exits || {})) t.exits.set(id, { to: e[0], amount: BigInt(e[1]) });
    for (const s of json.token.entered || []) t.entered.add(s);
  }
  return state;
}
