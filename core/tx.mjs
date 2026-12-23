// A small writer for Solana legacy transactions: just what a payment, a collection and a token transfer need.
import { base58 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2";
import { ed25519 } from "@noble/curves/ed25519";
import { REGISTRY, signWithScalar, publicOf, concat } from "./stealth.mjs";

const te = new TextEncoder();
export const SYSTEM = new Uint8Array(32);
export const MEMO = base58.decode("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const TOKEN = base58.decode("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"); // the SPL Token program
export const ATA = base58.decode("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"); // the associated token account program
export const FEE = 5000n; // lamports per signature
export const RENT_FLOOR = 890880n; // the least a new account may hold
export const LAMPORTS = 1_000_000_000n;

export function toKey(value) {
  if (value instanceof Uint8Array) { if (value.length !== 32) throw new Error("32 bytes expected"); return value; }
  let raw;
  try { raw = base58.decode(String(value).trim()); } catch { throw new Error("This is not a Solana address."); }
  if (raw.length !== 32) throw new Error("This is not a Solana address.");
  return raw;
}
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
function compact(n) {
  const out = [];
  for (;;) { const b = n & 0x7f; n >>= 7; if (n) out.push(b | 0x80); else { out.push(b); break; } }
  return Uint8Array.from(out);
}
function u64(n) {
  const out = new Uint8Array(8);
  let x = BigInt(n);
  for (let i = 0; i < 8; i++) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
}

export function transferIx(from, to, lamports, extra = []) {
  return {
    program: SYSTEM,
    keys: [{ key: toKey(from), signer: true, writable: true }, { key: toKey(to), signer: false, writable: true }, ...extra.map((k) => ({ key: toKey(k), signer: false, writable: false }))],
    data: concat(Uint8Array.of(2, 0, 0, 0), u64(lamports)),
  };
}
/* ── tokens ── */
const onCurve = (bytes) => { try { ed25519.ExtendedPoint.fromHex(bytes); return true; } catch { return false; } };
// The token account a wallet holds a given token in: an address derived from the wallet and the mint, with no key of its own.
export function tokenAccount(owner, mint) {
  const seeds = [toKey(owner), TOKEN, toKey(mint)];
  for (let bump = 255; bump >= 0; bump--) {
    const at = sha256(concat(...seeds, Uint8Array.of(bump), ATA, te.encode("ProgramDerivedAddress")));
    if (!onCurve(at)) return at;
  }
  throw new Error("No token account can be derived for this wallet.");
}
// Opens that account if it does not exist yet; does nothing when it does. The payer covers the rent.
export function openTokenAccountIx(payer, owner, mint) {
  const key = (k, signer, writable) => ({ key: toKey(k), signer, writable });
  return { program: ATA, keys: [key(payer, true, true), key(tokenAccount(owner, mint), false, true), key(owner, false, false), key(mint, false, false), key(SYSTEM, false, false), key(TOKEN, false, false)], data: Uint8Array.of(1) };
}
// Moves tokens between two token accounts. Naming the mint and its decimals lets the token program refuse a wrong token.
export function tokenTransferIx({ from, mint, to, authority, amount, decimals }) {
  const key = (k, signer, writable) => ({ key: toKey(k), signer, writable });
  return { program: TOKEN, keys: [key(from, false, true), key(mint, false, false), key(to, false, true), key(authority, true, false)], data: concat(Uint8Array.of(12), u64(amount), Uint8Array.of(decimals)) };
}
// "12.5" with 6 decimals is 12500000 units, and back.
export function textToUnits(text, decimals) {
  const m = new RegExp("^(\\d{0,15})(?:[.,](\\d{0," + decimals + "}))?$").exec(String(text).trim());
  if (!m || (!m[1] && !m[2])) throw new Error("Enter an amount, with " + decimals + " decimals at most.");
  return BigInt(m[1] || "0") * 10n ** BigInt(decimals) + BigInt((m[2] || "").padEnd(decimals, "0") || "0");
}
export function unitsToText(n, decimals) {
  const x = BigInt(n), one = 10n ** BigInt(decimals);
  const frac = decimals ? (x % one).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return (x / one).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (frac ? "." + frac : "");
}

export function memoIx(text) {
  return { program: MEMO, keys: [], data: te.encode(text) };
}

// The bytes that get signed.
export function message(payer, instructions, blockhash) {
  const metas = new Map();
  const put = (key, signer, writable) => {
    const id = hex(key), m = metas.get(id);
    if (m) { m.signer ||= signer; m.writable ||= writable; } else metas.set(id, { key, signer, writable });
  };
  put(toKey(payer), true, true);
  for (const ix of instructions) for (const k of ix.keys) put(k.key, k.signer, k.writable);
  for (const ix of instructions) put(ix.program, false, false);
  const rank = (m) => (m.signer ? 0 : 2) + (m.writable ? 0 : 1);
  // The payer went in first and the sort is stable, so it stays first among the writable signers.
  const ordered = [...metas.values()].sort((x, y) => rank(x) - rank(y));
  const index = new Map(ordered.map((m, i) => [hex(m.key), i]));
  const signers = ordered.filter((m) => m.signer).length;
  const parts = [
    Uint8Array.of(signers, ordered.filter((m) => m.signer && !m.writable).length, ordered.filter((m) => !m.signer && !m.writable).length),
    compact(ordered.length), ...ordered.map((m) => m.key),
    toKey(blockhash),
    compact(instructions.length),
  ];
  for (const ix of instructions) {
    parts.push(Uint8Array.of(index.get(hex(ix.program))), compact(ix.keys.length), Uint8Array.from(ix.keys.map((k) => index.get(hex(k.key)))), compact(ix.data.length), ix.data);
  }
  return { bytes: concat(...parts), signers: ordered.filter((m) => m.signer).map((m) => m.key) };
}
// A full transaction: the signatures, then the message. Missing signatures are left as zeroes.
export function wire(msg, signatures = []) {
  const sigs = msg.signers.map((_, i) => signatures[i] || new Uint8Array(64));
  return concat(compact(sigs.length), ...sigs, msg.bytes);
}

// A payment: lamports go to the one-time address, the registry is listed, the memo carries the ephemeral key.
export function paymentMessage({ from, oneTime, lamports, memo, blockhash }) {
  if (BigInt(lamports) < RENT_FLOOR) throw new Error("Solana needs at least 0.00089088 SOL in a new address.");
  return message(from, [transferIx(from, oneTime, lamports, [REGISTRY]), memoIx(memo)], blockhash);
}
// A collection: the one-time address pays its own fee and sends everything else on. Signed here, with its scalar.
export function collectTransaction({ scalar, to, balance, blockhash }) {
  const from = publicOf(scalar);
  const amount = BigInt(balance) - FEE;
  if (amount <= 0n) throw new Error("Nothing to collect at this address.");
  const msg = message(from, [transferIx(from, to, amount)], blockhash);
  return { bytes: wire(msg, [signWithScalar(msg.bytes, scalar)]), lamports: amount };
}

export function toBase64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
export function solToLamports(text) {
  const m = /^(\d{0,9})(?:[.,](\d{0,9}))?$/.exec(String(text).trim());
  if (!m || (!m[1] && !m[2])) throw new Error("Enter an amount in SOL.");
  return BigInt(m[1] || "0") * LAMPORTS + BigInt((m[2] || "").padEnd(9, "0"));
}
export function lamportsToSol(n) {
  const x = BigInt(n);
  const frac = (x % LAMPORTS).toString().padStart(9, "0").replace(/0+$/, "");
  return (x / LAMPORTS).toString() + (frac ? "." + frac : "");
}
