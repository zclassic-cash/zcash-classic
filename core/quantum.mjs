// Zcash Classic · post-quantum addresses, inside the layer.
//
// A post-quantum address (zcq1…) is the hash of an ML-DSA-65 public key (FIPS 204, a lattice signature).
// SOL that sits behind it in the layer moves only with an ML-DSA signature, so a machine that breaks
// ed25519 cannot sign for it. What this does NOT cover is said where it matters: Solana itself, the
// vault and the operator sign with ed25519.
//
// The key is not made from a wallet signature: a wallet signs with ed25519, and a key that hangs on
// one would be no stronger than it. It comes from 32 random bytes, kept as a recovery code (zcqkey1…).
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2";
import { bech32m } from "@scure/base";

const te = new TextEncoder();
export const SCHEME = "ML-DSA-65";
export const STANDARD = "FIPS 204";
export const PUBLIC_KEY_BYTES = 1952;
export const SIGNATURE_BYTES = 3309;
const ADDRESS = "zcq", CODE = "zcqkey", LIMIT = 120;
const join = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const tagged = (label, ...parts) => sha256(join(te.encode("zcash-classic/quantum/" + label + "/v1\0"), ...parts));

// The 32 bytes an address stands for: the hash of the public key.
export const idOf = (publicKey) => tagged("address", publicKey);
export const encodeAddress = (id) => bech32m.encode(ADDRESS, bech32m.toWords(id), LIMIT);
function decode(prefix, text) {
  const { prefix: p, words } = bech32m.decode(String(text), LIMIT);
  const raw = bech32m.fromWords(words);
  if (p !== prefix || raw.length !== 32) throw new Error("not a " + prefix + " value");
  return Uint8Array.from(raw);
}
export const decodeAddress = (text) => decode(ADDRESS, text);
export function isAddress(text) {
  try { decodeAddress(text); return true; } catch { return false; }
}

// 32 random bytes, and everything that follows from them. The recovery code is those 32 bytes: it is the key.
export function fromSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error("A seed of 32 bytes is expected.");
  const { publicKey, secretKey } = ml_dsa65.keygen(tagged("seed", seed));
  return { address: encodeAddress(idOf(publicKey)), publicKey, secretKey, code: bech32m.encode(CODE, bech32m.toWords(seed), LIMIT) };
}
export const create = () => fromSeed(crypto.getRandomValues(new Uint8Array(32)));
export function fromCode(code) {
  let seed;
  try { seed = decode(CODE, String(code).trim().toLowerCase()); } catch { throw new Error("This is not a recovery code. It starts with zcqkey1."); }
  return fromSeed(seed);
}

// Signing is deterministic here: the same key and the same entry always give the same signature.
export const sign = (message, secretKey) => ml_dsa65.sign(message, secretKey, { extraEntropy: false });
export function verify(signature, message, publicKey) {
  try { return ml_dsa65.verify(signature, message, publicKey); } catch { return false; }
}
