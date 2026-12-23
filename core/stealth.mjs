// Zcash Classic · private addresses on Solana.
// One file, no network, no state. The same code runs in the page and in Node.
//
// A private address is two public keys: S (spend) and V (view).
// To pay it, a sender picks a random r and computes
//     R = r·G                      published in the memo
//     ss = H(r·V ‖ R)              the recipient gets the same value from v·R
//     P = S + H(ss)·G              a fresh Solana address, used once
// The recipient scans the memos with v, recognises P and spends it with s + H(ss).
// Nothing on chain names S or V.

import { ed25519 } from "@noble/curves/ed25519";
import { sha512, sha256 } from "@noble/hashes/sha2";
import { bech32m, base58, base64urlnopad } from "@scure/base";

const Point = ed25519.ExtendedPoint;
const G = Point.BASE;
const L = ed25519.CURVE.n;
const te = new TextEncoder();

export const VERSION = 1;
export const HRP = "zcc";
export const VIEW_HRP = "zccview";
export const MEMO_PREFIX = "zcc:1:";
export const NOTE_MAX = 95; // bytes of UTF-8; every memo is padded to the same size
const NOTE_BOX = 96;

// The text a wallet signs to derive the keys. Changing one character changes every address.
export const SIGN_TEXT =
  "Zcash Classic\n\nSign to open your private address.\n\nThis signature is the key to your private address. Only sign it on a site you trust, and never share it.\n\nv1";

// An address nobody holds a key for. Every payment lists it, so payments can be found.
export const REGISTRY = sha256(te.encode("zcash-classic/registry/v1"));
export const REGISTRY_ADDRESS = base58.encode(REGISTRY);

export function concat(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function leToBig(bytes) {
  let x = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(bytes[i]);
  return x;
}
function bigToLe32(x) {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
}
function tagged(label, ...parts) {
  return sha512(concat(te.encode("zcash-classic/" + label + "/v1\0"), ...parts));
}
function toScalar(label, ...parts) {
  const x = leToBig(tagged(label, ...parts)) % L; // 512 bits reduced: uniform
  return x === 0n ? 1n : x;
}
function toPoint(bytes, what) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) throw new Error(what + ": 32 bytes expected");
  let p;
  try { p = Point.fromHex(bytes); p.assertValidity(); } catch { throw new Error(what + ": not a point on the curve"); }
  if (p.equals(Point.ZERO) || !p.isTorsionFree()) throw new Error(what + ": not a valid key");
  return p;
}
function randomBytes(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}

/* ── keys ─────────────────────────────────────────────────────────────── */

export function keysFromSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length < 32) throw new Error("seed: at least 32 bytes expected");
  const s = toScalar("spend", seed);
  const v = toScalar("view", seed);
  const S = G.multiply(s).toRawBytes();
  const V = G.multiply(v).toRawBytes();
  return { s, v, S, V, address: encodeAddress(S, V), viewKey: encodeViewKey(v, S) };
}
// From the wallet's signature of SIGN_TEXT (ed25519 signatures are deterministic: same wallet, same keys).
export function keysFromSignature(signature) {
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new Error("signature: 64 bytes expected");
  return keysFromSeed(tagged("keys", signature));
}
export function randomKeys() {
  return keysFromSeed(randomBytes(64));
}

export function encodeAddress(S, V) {
  toPoint(S, "spend key"); toPoint(V, "view key");
  return bech32m.encode(HRP, bech32m.toWords(concat(Uint8Array.of(VERSION), S, V)), 200);
}
export function decodeAddress(text) {
  let d;
  try { d = bech32m.decode(String(text).trim().toLowerCase(), 200); } catch { throw new Error("This is not a Zcash Classic address."); }
  if (d.prefix !== HRP) throw new Error("This is not a Zcash Classic address.");
  const raw = bech32m.fromWords(d.words);
  if (raw.length !== 65 || raw[0] !== VERSION) throw new Error("Unknown address version.");
  const S = raw.slice(1, 33), V = raw.slice(33, 65);
  toPoint(S, "spend key"); toPoint(V, "view key");
  return { S, V };
}
// A viewing key finds payments and reads notes. It cannot move anything.
export function encodeViewKey(v, S) {
  return bech32m.encode(VIEW_HRP, bech32m.toWords(concat(Uint8Array.of(VERSION), bigToLe32(v), S)), 200);
}
export function decodeViewKey(text) {
  let d;
  try { d = bech32m.decode(String(text).trim().toLowerCase(), 200); } catch { throw new Error("This is not a viewing key."); }
  if (d.prefix !== VIEW_HRP) throw new Error("This is not a viewing key.");
  const raw = bech32m.fromWords(d.words);
  if (raw.length !== 65 || raw[0] !== VERSION) throw new Error("Unknown viewing key version.");
  const v = leToBig(raw.slice(1, 33));
  const S = raw.slice(33, 65);
  if (v === 0n || v >= L) throw new Error("This is not a viewing key.");
  toPoint(S, "spend key");
  const V = G.multiply(v).toRawBytes();
  return { v, S, V, address: encodeAddress(S, V) };
}

/* ── the note (AES-256-GCM, key and nonce from the shared secret) ─────── */

async function noteKey(ss) {
  return globalThis.crypto.subtle.importKey("raw", tagged("note-key", ss).slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function seal(ss, note) {
  const text = te.encode(note || "");
  if (text.length > NOTE_MAX) throw new Error("The note is too long (" + NOTE_MAX + " bytes at most).");
  const box = new Uint8Array(NOTE_BOX);
  box[0] = text.length;
  box.set(text, 1);
  const iv = tagged("note-iv", ss).slice(0, 12); // one shared secret, one message: the nonce never repeats
  return new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, await noteKey(ss), box));
}
async function open(ss, sealed) {
  const iv = tagged("note-iv", ss).slice(0, 12);
  let box;
  try { box = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv }, await noteKey(ss), sealed)); } catch { return null; }
  if (box.length !== NOTE_BOX || box[0] > NOTE_MAX) return null;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(box.slice(1, 1 + box[0])); } catch { return null; }
}

/* ── paying an address ────────────────────────────────────────────────── */

// Returns the one-time Solana address to pay and the memo to attach to the payment.
export async function preparePayment(address, note = "", entropy = randomBytes(64)) {
  const { S, V } = decodeAddress(address);
  const r = toScalar("ephemeral", entropy);
  const R = G.multiply(r).toRawBytes();
  const shared = toPoint(V, "view key").multiply(r).toRawBytes();
  const ss = tagged("shared", shared, R);
  const P = toPoint(S, "spend key").add(G.multiply(toScalar("tweak", ss))).toRawBytes();
  const sealed = await seal(ss, note);
  const memo = MEMO_PREFIX + base64urlnopad.encode(concat(R, Uint8Array.of(tagged("tag", ss)[0]), sealed));
  return { oneTime: P, oneTimeAddress: base58.encode(P), memo };
}

/* ── finding payments ─────────────────────────────────────────────────── */

// Pulls the payment memos out of whatever text an RPC node returns for a transaction.
export function memosIn(text) {
  const out = [];
  if (typeof text !== "string") return out;
  const re = /zcc:1:([A-Za-z0-9_-]{60,400})/g;
  for (let m; (m = re.exec(text)); ) out.push(MEMO_PREFIX + m[1]);
  return out;
}
// With the view key: is this memo a payment to me? If so, which address holds it, and what does the note say?
export async function readPayment(memo, { v, S }) {
  if (typeof memo !== "string" || !memo.startsWith(MEMO_PREFIX)) return null;
  let raw;
  try { raw = base64urlnopad.decode(memo.slice(MEMO_PREFIX.length)); } catch { return null; }
  if (raw.length !== 32 + 1 + NOTE_BOX + 16) return null;
  let Rp;
  try { Rp = toPoint(raw.slice(0, 32), "ephemeral key"); } catch { return null; }
  const ss = tagged("shared", Rp.multiply(v).toRawBytes(), raw.slice(0, 32));
  if (tagged("tag", ss)[0] !== raw[32]) return null; // 255 times out of 256 a stranger's payment stops here
  const note = await open(ss, raw.slice(33));
  if (note === null) return null;
  const tweak = toScalar("tweak", ss);
  const P = toPoint(S, "spend key").add(G.multiply(tweak)).toRawBytes();
  return { oneTime: P, oneTimeAddress: base58.encode(P), tweak, note };
}

/* ── spending a one-time address ──────────────────────────────────────── */

// The private scalar of a one-time address. Only the spend key gives it.
export function oneTimeScalar(s, tweak) {
  return (s + tweak) % L;
}
// A standard ed25519 signature made from a scalar instead of a seed. Solana verifies it like any other.
export function signWithScalar(message, scalar) {
  const a = ((scalar % L) + L) % L;
  if (a === 0n) throw new Error("empty key");
  const A = G.multiply(a).toRawBytes();
  const prefix = tagged("nonce", bigToLe32(a)).slice(0, 32);
  const r = leToBig(sha512(concat(prefix, message))) % L || 1n;
  const Rs = G.multiply(r).toRawBytes();
  const k = leToBig(sha512(concat(Rs, A, message))) % L;
  return concat(Rs, bigToLe32((r + k * a) % L));
}
export function publicOf(scalar) {
  return G.multiply(((scalar % L) + L) % L).toRawBytes();
}
export function verify(signature, message, publicKey) {
  try { return ed25519.verify(signature, message, publicKey); } catch { return false; }
}
export { base58, bigToLe32, leToBig };
