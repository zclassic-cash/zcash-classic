// The operator of the layer. It orders entries into blocks, watches the vault on Solana for SOL
// and for the layer's token coming in, pays exits from the vault, and writes each block hash on Solana.
// The rules themselves live in core/layer.mjs: this file cannot make a block the rules refuse.
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha2";
import { base58 } from "@scure/base";
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import * as L from "../core/layer.mjs";
import * as Q from "../core/quantum.mjs";
import * as T from "../core/tx.mjs";
import { concat } from "../core/stealth.mjs";

const te = new TextEncoder();
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const unb64 = (text) => new Uint8Array(Buffer.from(text, "base64"));
export class Conflict extends Error {}

/* ── keys: one secret gives the vault key and the key that pays for anchors ── */

export function operatorKeys(secret) {
  const raw = typeof secret === "string" ? Uint8Array.from(Buffer.from(secret.trim(), "hex")) : secret;
  if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new Error("The operator secret must be 32 bytes (64 hex characters).");
  const make = (label) => {
    const seed = sha256(concat(te.encode("zcash-classic/operator/" + label + "/v1\0"), raw));
    return { address: base58.encode(ed25519.getPublicKey(seed)), sign: (message) => ed25519.sign(message, seed) };
  };
  return { vault: make("vault"), anchor: make("anchor") };
}

/* ── storage ──────────────────────────────────────────────────────────── */

// The head is written only if nobody else wrote it in between: two operators cannot both win.
export function memoryStore() {
  let head = null, rev = 0;
  const blocks = new Map();
  return {
    async readHead() { return { head: head ? structuredClone(head) : null, tag: rev }; },
    async writeHead(next, tag) { if (tag !== rev) throw new Conflict(); head = structuredClone(next); rev++; },
    async putBlock(b) { blocks.set(b.height, structuredClone(b)); },
    async getBlocks(from, limit) { const out = []; for (let h = from; h < from + limit && blocks.has(h); h++) out.push(structuredClone(blocks.get(h))); return out; },
  };
}
export function diskStore(dir) {
  mkdirSync(join(dir, "blocks"), { recursive: true });
  const file = join(dir, "head.json");
  const current = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
  return {
    async readHead() { const head = current(); return { head, tag: head ? head.rev : 0 }; },
    async writeHead(next, tag) {
      const now = current();
      if ((now ? now.rev : 0) !== tag) throw new Conflict();
      writeFileSync(file + ".tmp", JSON.stringify({ ...next, rev: tag + 1 }));
      renameSync(file + ".tmp", file);
    },
    async putBlock(b) { writeFileSync(join(dir, "blocks", b.height + ".json"), JSON.stringify(b)); },
    async getBlocks(from, limit) {
      const out = [];
      for (let h = from; h < from + limit; h++) { const f = join(dir, "blocks", h + ".json"); if (!existsSync(f)) break; out.push(JSON.parse(readFileSync(f, "utf8"))); }
      return out;
    },
  };
}

/* ── Solana ───────────────────────────────────────────────────────────── */

// How much a finalized transaction added to the vault. Read from the balances Solana recorded, not from its instructions.
export function credited(tx, vault) {
  if (!tx || !tx.meta || tx.meta.err) return 0n;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const i = keys.indexOf(vault);
  if (i < 0) return 0n;
  const delta = BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]);
  return delta > 0n ? delta : 0n;
}
// The same for the layer's token: how many units a finalized transaction added to one token account.
export function tokenCredited(tx, account, mint) {
  if (!tx || !tx.meta || tx.meta.err) return 0n;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const i = keys.indexOf(account);
  if (i < 0) return 0n;
  const at = (list) => { const b = (list || []).find((x) => x.accountIndex === i && x.mint === mint); return b ? BigInt(b.uiTokenAmount.amount) : 0n; };
  const delta = at(tx.meta.postTokenBalances) - at(tx.meta.preTokenBalances);
  return delta > 0n ? delta : 0n;
}
export function solanaNode(rpcUrl = "https://api.mainnet-beta.solana.com", fetchImpl = fetch, timeoutMs = 12_000) {
  const urls = (Array.isArray(rpcUrl) ? rpcUrl : [rpcUrl]).filter(Boolean);
  let id = 0, first = 0;
  // Each node is asked in turn. A node that is busy, silent or broken is skipped; a refusal by Solana itself is final.
  async function call(method, params) {
    let last = new Error("Solana did not answer.");
    for (let k = 0; k < urls.length; k++) {
      const at = (first + k) % urls.length;
      let r, j = null;
      try {
        r = await fetchImpl(urls[at], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs) });
        j = await r.json().catch(() => null);
      } catch (e) { last = new Error("Solana did not answer (" + (e.name || "network") + ")."); continue; }
      if (!j) { last = new Error("Solana did not answer (HTTP " + r.status + ")."); continue; }
      if (j.error && (r.status === 429 || r.status >= 500 || [429, -32005, -32603].includes(j.error.code))) { last = new Error(j.error.message || "The node is busy."); continue; }
      first = at;
      if (j.error) throw new Error(j.error.message || "Solana refused " + method + ".");
      return j.result;
    }
    throw last;
  }
  // Every finalized transaction that touched an address after `after`, oldest first.
  async function history(address, after) {
    const rows = [];
    for (let before, page = 0; page < 10; page++) {
      const part = await call("getSignaturesForAddress", [address, { limit: 1000, commitment: "finalized", ...(after ? { until: after } : {}), ...(before ? { before } : {}) }]);
      rows.push(...part);
      if (part.length < 1000) break;
      before = part[part.length - 1].signature;
    }
    return rows.reverse();
  }
  return {
    // Token transfers into the vault's token account, read the same way as SOL coming into the vault.
    async tokenIncoming(account, mint, after) {
      const out = [];
      for (const r of await history(account, after)) {
        if (r.err || !L.readTokenEnterMemo(r.memo)) { out.push({ signature: r.signature, skip: true }); continue; }
        const tx = await call("getTransaction", [r.signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);
        out.push({ signature: r.signature, memo: r.memo, amount: tokenCredited(tx, account, mint) });
      }
      return out;
    },
    // What a token account holds. An account that was never opened holds nothing.
    async tokenBalance(account) {
      try { return BigInt((await call("getTokenAccountBalance", [account, { commitment: "confirmed" }])).value.amount); }
      catch (e) { if (/could not find account|Invalid param/i.test(e.message)) return 0n; throw e; }
    },
    async hasAccount(address) { return (await call("getAccountInfo", [address, { commitment: "confirmed", encoding: "base64", dataSlice: { offset: 0, length: 0 } }])).value !== null; },
    // Everything that touched the vault after `after`, oldest first, finalized only.
    async incoming(vault, after) {
      const rows = await history(vault, after);
      const out = [];
      for (const r of rows) {
        if (r.err || !L.readEnterMemo(r.memo)) { out.push({ signature: r.signature, skip: true }); continue; }
        const tx = await call("getTransaction", [r.signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 1 }]);
        out.push({ signature: r.signature, memo: r.memo, lamports: credited(tx, vault) });
      }
      return out;
    },
    async balance(address) { return BigInt((await call("getBalance", [address, { commitment: "confirmed" }])).value); },
    async blockhash() { return (await call("getLatestBlockhash", [{ commitment: "finalized" }])).value; },
    async height() { return call("getBlockHeight", [{ commitment: "finalized" }]); },
    async send(bytes) {
      try { return await call("sendTransaction", [b64(bytes), { encoding: "base64", preflightCommitment: "finalized", maxRetries: 5 }]); }
      catch (e) { if (/already been processed/i.test(e.message)) return null; throw e; }
    },
    async status(signature) { return (await call("getSignatureStatuses", [[signature], { searchTransactionHistory: true }])).value[0]; },
  };
}
// A stand-in for Solana, for tests and for the local server. Nothing leaves the machine.
export function fakeSolana() {
  const rows = [], balances = new Map(), sent = new Map(), trows = [], tokens = new Map(), closed = new Set();
  let n = 0, height = 1000;
  const add = (a, d) => balances.set(a, (balances.get(a) || 0n) + d);
  const tadd = (a, d) => tokens.set(a, (tokens.get(a) || 0n) + d);
  return {
    fake: true, sent, balances, tokens, closed,
    // tokens: a transfer into the vault's token account, with the memo that names the one-time address
    enterToken(account, to, amount, hint = "") {
      const signature = base58.encode(concat(sha256(te.encode("fake-t-" + ++n)), sha256(te.encode("fake-u-" + n))));
      trows.push({ signature, memo: "[" + 1 + "] " + L.tokenEnterMemo(to, hint), amount: BigInt(amount) });
      tadd(account, BigInt(amount));
      return signature;
    },
    async tokenIncoming(account, mint, after) { return trows.slice(after ? trows.findIndex((r) => r.signature === after) + 1 : 0); },
    async tokenBalance(account) { return tokens.get(account) || 0n; },
    async hasAccount(address) { return !closed.has(address); },
    enter(vault, to, lamports, hint = "") {
      const signature = base58.encode(concat(sha256(te.encode("fake-a-" + ++n)), sha256(te.encode("fake-b-" + n))));
      rows.push({ signature, memo: "[" + 1 + "] " + L.enterMemo(to, hint), lamports: BigInt(lamports) });
      add(vault, BigInt(lamports));
      return signature;
    },
    async incoming(vault, after) { return rows.slice(after ? rows.findIndex((r) => r.signature === after) + 1 : 0); },
    async balance(address) { return balances.get(address) || 0n; },
    async blockhash() { return { blockhash: base58.encode(sha256(te.encode("fake-hash-" + height))), lastValidBlockHeight: height + 150 }; },
    async height() { return ++height; },
    async send(bytes, info = {}) {
      const signature = base58.encode(bytes.slice(1, 65));
      if (sent.has(signature)) return signature;
      sent.set(signature, info);
      if (info.from) { add(info.from, -info.lamports); add(info.to, info.lamports - L.EXIT_FEE); }
      if (info.token) { tadd(info.token.from, -info.token.amount); tadd(info.token.to, info.token.amount); }
      if (info.open) closed.delete(info.open);
      return signature;
    },
    async status(signature) { return sent.has(signature) ? { err: null, confirmationStatus: "finalized" } : null; },
  };
}

/* ── the operator ─────────────────────────────────────────────────────── */

export function createLayer({ store, solana, keys, mode = "open", now = () => Date.now(), token: asked = null }) {
  const vault = keys.vault.address;
  const chain = L.chainOf(vault);
  // The layer's token, if it carries one: its mint, and the vault's token account for it (derived, with no key of its own).
  const token = asked && asked.mint ? { mint: asked.mint, decimals: Number(asked.decimals ?? 6), symbol: String(asked.symbol || "TOKEN"), account: base58.encode(T.tokenAccount(vault, asked.mint)) } : null;
  let tokenCache = { at: 0, value: null };
  const fresh = () => ({ v: 1, chain, height: 0, hash: chain, time: 0, state: L.exportState(L.newState()), cursor: "", sending: {}, anchor: null, lease: 0, ticked: 0, tail: [] });
  const TAIL = 6;
  let heldCache = { at: 0, value: null };

  async function load() {
    const { head, tag } = await store.readHead();
    if (head && head.chain !== chain) throw new Error("The stored layer belongs to another vault.");
    return { head: head || fresh(), tag };
  }
  // Reads the head, lets `change` edit it and name new entries, seals a block if there are any, and writes it back.
  // If someone else wrote in between, it starts again from what they wrote.
  async function commit(change) {
    for (let attempt = 0; ; attempt++) {
      const { head, tag } = await load();
      const state = L.importState(head.state);
      const answer = await change(head, state);
      if (answer === false) return null; // nothing to do
      const entries = answer || [];
      let block = null;
      if (entries.length) {
        block = L.seal(state, head, entries, Math.max(Math.floor(now() / 1000), head.time), chain);
        Object.assign(head, { height: block.height, hash: block.hash, time: block.time, state: L.exportState(state), tail: [...(head.tail || []), block].slice(-TAIL) });
      }
      try { await store.writeHead(head, tag); } catch (e) { if (e instanceof Conflict && attempt < 6) continue; throw e; }
      // If this write fails the block is not lost: it is in the head's tail, and the next tick writes it again.
      if (block) { await store.putBlock(block).catch(() => {}); heldCache = { at: 0, value: null }; tokenCache = { at: 0, value: null }; } // what the vault holds is read again after every block
      return block || true;
    }
  }

  async function submit(tx) {
    // Only what a holder can sign is taken from outside. An enter comes from Solana, a receipt from the operator.
    const SHAPES = {
      pay: (t) => ({ kind: "pay", from: t.from, to: t.to, lamports: t.lamports, nonce: t.nonce, hint: t.hint || "", sig: t.sig }),
      exit: (t) => ({ kind: "exit", from: t.from, solanaTo: t.solanaTo, lamports: t.lamports, nonce: t.nonce, sig: t.sig }),
      lock: (t) => ({ kind: "lock", from: t.from, to: t.to, lamports: t.lamports, nonce: t.nonce, sig: t.sig }),
      qpay: (t) => ({ kind: "qpay", from: t.from, to: t.to, lamports: t.lamports, nonce: t.nonce, ...(t.hint ? { hint: t.hint } : {}), pub: t.pub, sig: t.sig }),
      qexit: (t) => ({ kind: "qexit", from: t.from, solanaTo: t.solanaTo, lamports: t.lamports, nonce: t.nonce, pub: t.pub, sig: t.sig }),
      tpay: (t) => ({ kind: "tpay", from: t.from, to: t.to, amount: t.amount, nonce: t.nonce, hint: t.hint || "", sig: t.sig }),
      texit: (t) => ({ kind: "texit", from: t.from, solanaTo: t.solanaTo, amount: t.amount, nonce: t.nonce, sig: t.sig }),
    };
    if (!tx || !Object.hasOwn(SHAPES, tx.kind)) throw new L.LayerError("bad-entry", "Only pay, exit, lock, qpay, qexit, tpay and texit entries can be sent to the layer.");
    const clean = SHAPES[tx.kind](tx);
    if (clean.kind === "tpay" || clean.kind === "texit") {
      if (!token) throw new L.LayerError("bad-entry", "This layer carries no token.");
      if (clean.kind === "texit") {
        L.body(clean); // the shape first: a broken address never reaches Solana
        // The vault pays into the wallet's own token account, and does not open one: that would cost it rent for every stranger.
        let there;
        try { there = await solana.hasAccount(base58.encode(T.tokenAccount(clean.solanaTo, token.mint))); }
        catch { throw new L.LayerError("solana-away", "Solana did not answer, so the receiving wallet could not be checked. Try again in a moment."); }
        if (!there) throw new L.LayerError("no-token-account", "This Solana wallet has no " + token.symbol + " account yet. Exit to a wallet that already holds some.");
      }
    }
    const block = await commit(() => [clean]);
    return { id: L.idOf(clean), height: block.height, hash: block.hash };
  }

  // SOL that reached the vault on Solana becomes an entry in the layer.
  async function takeEntries() {
    const { head } = await load();
    const rows = await solana.incoming(vault, head.cursor);
    if (!rows.length) return 0;
    let count = 0;
    await commit((h, state) => {
      const entries = [];
      for (const r of rows) {
        const memo = r.skip || !r.lamports ? null : L.readEnterMemo(r.memo);
        if (!memo || state.entered.has(r.signature)) continue;
        const tx = { kind: "enter", solana: r.signature, to: memo.to, lamports: r.lamports.toString(), hint: memo.hint };
        try { L.body(tx); } catch { continue; }
        entries.push(tx);
      }
      h.cursor = rows[rows.length - 1].signature;
      count = entries.length;
      return entries;
    });
    return count;
  }
  // The vault's token account must exist before anyone can send tokens to it. The anchor key pays to open it, once.
  async function openTokenAccount() {
    if (!token) return false;
    const { head } = await load();
    if (head.tokenAccount === token.account) return false;
    if (await solana.hasAccount(token.account)) { await commit((h) => { h.tokenAccount = token.account; }); return false; }
    const bh = await solana.blockhash();
    const msg = T.message(keys.anchor.address, [T.openTokenAccountIx(keys.anchor.address, vault, token.mint)], bh.blockhash);
    await solana.send(T.wire(msg, [keys.anchor.sign(msg.bytes)]), { open: token.account });
    return true;
  }
  // Tokens that reached the vault's token account on Solana become entries too.
  async function takeTokenEntries() {
    if (!token) return 0;
    const { head } = await load();
    const rows = await solana.tokenIncoming(token.account, token.mint, head.tcursor || "");
    if (!rows.length) return 0;
    let count = 0;
    await commit((h, state) => {
      const entries = [];
      for (const r of rows) {
        const memo = r.skip || !r.amount ? null : L.readTokenEnterMemo(r.memo);
        if (!memo || state.token.entered.has(r.signature)) continue;
        const tx = { kind: "tenter", solana: r.signature, mint: token.mint, to: memo.to, amount: r.amount.toString(), hint: memo.hint };
        try { L.body(tx); } catch { continue; }
        entries.push(tx);
      }
      h.tcursor = rows[rows.length - 1].signature;
      count = entries.length;
      return entries;
    });
    return count;
  }
  // A token exit is one Solana transaction too. The vault signs as the owner of the tokens; the anchor key pays the fee,
  // so the SOL the vault holds for the layer is never spent on fees.
  async function payTokenExits() {
    if (!token) return 0;
    const { head } = await load();
    const state = L.importState(head.state);
    const receipts = [];
    for (const [id, e] of state.token.exits) {
      let x = head.sending[id];
      if (x && x.failed && now() - x.at < 600_000) continue;
      const to = base58.encode(T.tokenAccount(e.to, token.mint));
      if (!x || x.failed) {
        const bh = await solana.blockhash();
        const msg = T.message(keys.anchor.address, [T.tokenTransferIx({ from: token.account, mint: token.mint, to, authority: vault, amount: e.amount, decimals: token.decimals }), T.memoIx(L.EXIT_PREFIX + id)], bh.blockhash);
        const sigs = msg.signers.map((k) => (base58.encode(k) === vault ? keys.vault : keys.anchor).sign(msg.bytes));
        x = { tx: b64(T.wire(msg, sigs)), signature: base58.encode(sigs[0]), lastValid: bh.lastValidBlockHeight };
        const kept = await commit((h) => { if (h.sending[id] && !h.sending[id].failed) return false; h.sending[id] = x; });
        if (kept === null) continue;
      }
      try { await solana.send(unb64(x.tx), { token: { from: token.account, to, amount: e.amount } }); } catch { /* looked at again below */ }
      const st = await solana.status(x.signature);
      if (st && !st.err && st.confirmationStatus === "finalized") receipts.push({ kind: "treceipt", exit: id, solana: x.signature });
      else if (st && st.err) await commit((h) => { h.sending[id] = { failed: JSON.stringify(st.err), at: now() }; });
      else if (!st && (await solana.height()) > x.lastValid) await commit((h) => { delete h.sending[id]; });
    }
    if (receipts.length) await commit((h, s) => { const live = receipts.filter((r) => s.token.exits.has(r.exit)); for (const r of live) delete h.sending[r.exit]; return live; });
    return receipts.length;
  }
  // Each exit is paid by one Solana transaction, signed once and kept. Sending the same bytes twice pays once.
  async function payExits() {
    const { head } = await load();
    const state = L.importState(head.state);
    const receipts = [];
    for (const [id, e] of state.exits) {
      let x = head.sending[id];
      if (x && x.failed && now() - x.at < 600_000) continue;
      if (!x || x.failed) {
        const bh = await solana.blockhash();
        const msg = T.message(vault, [T.transferIx(vault, e.to, e.lamports - L.EXIT_FEE), T.memoIx(L.EXIT_PREFIX + id)], bh.blockhash);
        const sig = keys.vault.sign(msg.bytes);
        x = { tx: b64(T.wire(msg, [sig])), signature: base58.encode(sig), lastValid: bh.lastValidBlockHeight };
        const kept = await commit((h) => { if (h.sending[id] && !h.sending[id].failed) return false; h.sending[id] = x; });
        if (kept === null) continue; // someone else prepared it first: let them send it
      }
      try { await solana.send(unb64(x.tx), { from: vault, to: e.to, lamports: e.lamports }); } catch { /* looked at again below */ }
      const st = await solana.status(x.signature);
      if (st && !st.err && st.confirmationStatus === "finalized") receipts.push({ kind: "receipt", exit: id, solana: x.signature });
      else if (st && st.err) await commit((h) => { h.sending[id] = { failed: JSON.stringify(st.err), at: now() }; });
      else if (!st && (await solana.height()) > x.lastValid) await commit((h) => { delete h.sending[id]; }); // it can no longer land: sign a new one next time
    }
    if (receipts.length) await commit((h, s) => { const live = receipts.filter((r) => s.exits.has(r.exit)); for (const r of live) delete h.sending[r.exit]; return live; });
    return receipts.length;
  }
  // The newest block hash goes on Solana, in a memo paid by the anchor key.
  async function anchor() {
    const { head } = await load();
    if (!head.height || (head.anchor && head.anchor.height >= head.height)) return false;
    const bh = await solana.blockhash();
    const msg = T.message(keys.anchor.address, [T.memoIx(L.ANCHOR_PREFIX + head.height + ":" + head.hash)], bh.blockhash);
    const sig = keys.anchor.sign(msg.bytes), signature = base58.encode(sig);
    await solana.send(T.wire(msg, [sig]), { anchor: head.height });
    await commit((h) => { h.anchor = { height: head.height, hash: head.hash, signature, time: Math.floor(now() / 1000) }; });
    return true;
  }
  // Every recent block must have its own file. One that is missing is written again from the head's tail.
  async function mend() {
    const { head } = await load();
    const tail = head.tail || [];
    if (!tail.length) return 0;
    const have = new Set((await store.getBlocks(tail[0].height, tail.length)).map((b) => b.height));
    let n = 0;
    for (const b of tail) if (!have.has(b.height)) { await store.putBlock(b); n++; }
    return n;
  }
  async function tick() {
    const t = now();
    const taken = await commit((h) => { if (h.lease > t) return false; h.lease = t + 45_000; });
    if (taken === null) return { busy: true };
    const out = { mended: 0, entered: 0, paid: 0, ...(token ? { tokenEntered: 0, tokenPaid: 0 } : {}), anchored: false, problems: [] };
    for (const [name, step] of [["mended", mend], ["entered", takeEntries], ["paid", payExits], ...(token ? [["tokenOpened", openTokenAccount], ["tokenEntered", takeTokenEntries], ["tokenPaid", payTokenExits]] : []), ["anchored", anchor]]) {
      try { out[name] = await step(); } catch (e) { out.problems.push(name + ": " + e.message); }
    }
    await commit((h) => { h.lease = 0; h.ticked = now(); h.problems = out.problems; });
    return out;
  }

  async function status() {
    const { head } = await load();
    const state = L.importState(head.state);
    if (now() - heldCache.at > 10_000) { try { heldCache = { at: now(), value: (await solana.balance(vault)).toString() }; } catch { heldCache = { at: now() - 7_000, value: heldCache.value }; } }
    let leaving = 0n, funded = 0;
    for (const e of state.exits.values()) leaving += e.lamports;
    for (const a of state.accounts.values()) if (a.balance > 0n) funded++;
    // The token: what the layer says is inside, against what the vault's token account holds on Solana.
    let tokenPart = {};
    if (token) {
      if (now() - tokenCache.at > 10_000) { try { tokenCache = { at: now(), value: (await solana.tokenBalance(token.account)).toString() }; } catch { tokenCache = { at: now() - 7_000, value: tokenCache.value }; } }
      let tleaving = 0n, tfunded = 0;
      for (const e of state.token.exits.values()) tleaving += e.amount;
      for (const v of state.token.accounts.values()) if (v > 0n) tfunded++;
      const owed = state.token.inside + tleaving;
      tokenPart = { token: {
        symbol: token.symbol, mint: token.mint, decimals: token.decimals, vaultAccount: token.account,
        inside: state.token.inside.toString(), addresses: tfunded, leaving: { count: state.token.exits.size, amount: tleaving.toString() },
        minExit: L.MIN_TOKEN_EXIT.toString(), exitFeePaidBy: "the operator", vaultAccountOpen: head.tokenAccount === token.account,
        ...(tokenCache.value !== null ? { heldOnSolana: tokenCache.value, covered: BigInt(tokenCache.value) >= owed } : {}),
        memo: L.TOKEN_ENTER_PREFIX + "<one-time address>:<hint>",
      } };
    }
    let behind = 0n, qfunded = 0;
    for (const a of state.quantum.values()) if (a.balance > 0n) { behind += a.balance; qfunded++; }
    // A value that could not be read, or that does not exist yet, is left out: nothing here is ever empty.
    return {
      open: true, mode, chain, vault, anchorPayer: keys.anchor.address,
      custody: { kind: "custodial", vault: "an ordinary Solana wallet", operators: 1, operatorCan: ["seal or refuse an entry", "delay or withhold an exit"], operatorCannot: ["forge a pay entry", "forge an exit entry", "forge an entry of a post-quantum address", "credit an address without a Solana transfer into the vault"] },
      height: head.height, hash: head.hash, ...(head.time ? { time: head.time } : {}), addresses: funded,
      inside: state.inside.toString(), leaving: { count: state.exits.size, lamports: leaving.toString() },
      // Post-quantum addresses: SOL inside the layer that only an ML-DSA signature can move. Part of `inside`, not on top of it.
      quantum: { scheme: Q.SCHEME, standard: Q.STANDARD, addresses: qfunded, lamports: behind.toString() },
      ...tokenPart,
      ...(heldCache.value !== null ? { heldOnSolana: heldCache.value } : {}),
      // What the layer owes (balances inside plus exits not yet paid) against what the vault holds on Solana. Anyone can redo this sum.
      ...(heldCache.value !== null ? { solvency: { owed: (state.inside + leaving).toString(), held: heldCache.value, covered: BigInt(heldCache.value) >= state.inside + leaving, checkYourself: "replay /api/layer/blocks, then read the vault's balance on Solana" } } : {}),
      ...(head.anchor ? { anchor: head.anchor } : {}), ticked: head.ticked,
      rules: { protocolFeeLamports: 0, exitNetworkFeeLamports: Number(L.EXIT_FEE), minExitLamports: Number(L.MIN_EXIT) },
      memos: { enter: L.ENTER_PREFIX + "<one-time address>:<hint>", exit: L.EXIT_PREFIX + "<exit id>", anchor: L.ANCHOR_PREFIX + "<height>:<block hash>" },
    };
  }
  async function blocks(from, limit) {
    const { head } = await load();
    const list = (await store.getBlocks(from, limit)).filter((b) => b.height <= head.height);
    // A recent block whose own file is not there yet is served from the head's tail.
    const tail = new Map((head.tail || []).map((b) => [b.height, b]));
    while (list.length < limit && tail.has(from + list.length)) list.push(tail.get(from + list.length));
    return { height: head.height, hash: head.hash, blocks: list };
  }
  // The ledger as it stands: the head and every balance. Read-only, for the RPC.
  async function ledger() {
    const { head } = await load();
    return { head, state: L.importState(head.state) };
  }
  return { chain, vault, mode, token, submit, tick, status, blocks, ledger, solana };
}
