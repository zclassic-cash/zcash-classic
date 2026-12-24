# Zcash Classic

Private addresses on Solana. You post one address; every payment lands on a fresh Solana address that only your key can find and spend. For these direct payments there is no contract, no pool, no custody and no protocol fee. The layer (below) is different: its SOL sits in a vault held by one operator.

Independent project. Not affiliated with Zcash, Electric Coin Co. or Zclassic. Not audited.

## How it works

A private address (`zcc1…`) holds two public keys, `S` (spend) and `V` (view).

    payer:      r random,  R = r·G,  ss = H(r·V ‖ R),  P = S + H(ss)·G
    payment:    a SOL transfer to P, the registry listed as a read-only account,
                and a memo  zcc:1:base64url(R ‖ tag ‖ sealed note)
    recipient:  ss = H(v·R ‖ R)  →  same P;  spends with  p = s + H(ss)

The sender and the amount stay public. What is hidden is who received the payment, and the note. This is not zk-SNARK shielding.

## Layout

    core/stealth.mjs   keys, addresses, one-time addresses, notes, scalar signatures
    core/tx.mjs        a small Solana transaction writer (payment, collection)
    core/layer.mjs     the layer's rules: entries, state, blocks
    core/quantum.mjs   post-quantum addresses: ML-DSA-65 keys, addresses, signatures
    server/app.mjs     /api/health, /api/feed, /api/rpc (a narrow relay); holds no user key
    site/              the page; assets/engine.js is core/ packed into one file
    test/              node --test test/
    scripts/check-mainnet.mjs   asks Solana mainnet to simulate a payment and to verify a one-time signature

## Run it

    npm install
    npm test
    node scripts/bundle.mjs
    node server/serve.mjs          # http://localhost:8815
    node scripts/check-mainnet.mjs # simulation only, nothing is sent

## The launchpad

`/launchpad` launches coins on Raydium LaunchLab (SOL curve, one billion coins, a Raydium pool at 85 SOL with its liquidity burned). The launcher signs one transaction, about 0.021 SOL. The pool's creator is a Solana wallet made for that coin alone, so the coin's creator fee (1% of every trade) can only go where the engine sends it: into the layer, to an address of the layer that belongs to the coin, its vault.

- **Sweep.** Once 0.01 SOL is waiting, the coin's wallet claims it, unwraps it and sends it to the layer's vault with the memo `zcd:1:<coin vault>`, in one transaction.
- **Share.** One fifth of what a vault receives is paid, inside the layer, to a one-time address of the launcher's private address.
- **Burn.** A holder burns coins on Solana with the memo `zcr:1:<coin id>:<one-time address>:<hint>`. When the burn is final, the vault pays `vault * burned / circulating` to that address.

Custody: every coin wallet and every vault is derived from the operator's secret (`server/pad.mjs`, `padSeeds`). A burn is paid by the engine, not by a program. Not audited.

`server/pad-chain.mjs` builds every transaction (Raydium SDK), `server/pad.mjs` is the engine, `server/pad-api.mjs` the routes under `/api/pad`, `server/pad-fake.mjs` a stand-in for Solana used by the tests and the local server.

    node --test test/pad.test.mjs          the whole path against the stand-in: launch, trade, sweep, share, burn
    node scripts/check-pad-mainnet.mjs     every transaction rehearsed by Solana mainnet; nothing is sent

## Phones

The site works on iPhone and Android. A phone's browser has no wallet extension, so Connect wallet offers to reopen the
page inside Phantom, Solflare or Backpack (each wallet's documented browse link), where the wallet signs as it does on
a computer; for another wallet, the link is copied and pasted into that wallet's own browser. An address can be shared
as a pay link (`/#pay=zcc1…`, the address stays after the `#`, so no server sees it) that opens the Pay tab with the
address filled in. Fields do not zoom on focus, the layout keeps clear of the notch, and the page has a home-screen
icon. Checked on Safari's engine as an iPhone and an iPad and on Chrome as an Android phone; not on every real device.

## Limits

SOL only. A new address must receive at least 0.00089088 SOL. Whoever obtains the wallet signature of the fixed text obtains the keys. Collecting into a wallet people already know links that payment to it.

MIT licence.

## The API

JSON, no API key. The server holds no user key. Where the layer is open it holds the operator's key, which controls the vault.

| Route | What it does |
|---|---|
| `GET /api/health` | What this is, the constants a client needs, the route list, the latest Solana slot read. |
| `GET /api/feed?limit=&before=` | Payment memos listed at the registry address, newest first, with a cursor. |
| `GET /api/payment?signature=` | Reads one transaction from Solana: is it a payment made with this protocol, and what does everyone see of it? |
| `GET /api/address?value=` | Reads an address (`zcc1…`) or a viewing key (`zccview1…`). A viewing key's secret half is never returned. |
| `POST /api/rpc` | One JSON-RPC call to Solana, from a short list of methods. |
| `GET /api/openapi.json` | This list, in OpenAPI form. |

More than one Solana node is asked: a busy or silent node is skipped, and reads that may be a few seconds old are
served from the last good answer in the meantime. Every refusal is JSON, `{"error":{"code","message"}}`.

Checks, all read-only:

- `node --test test/` : the engine, the layer's rules and the API against a stand-in for the Solana nodes.
- `node scripts/check-mainnet.mjs` : mainnet simulates a payment and verifies a one-time signature.
- `node scripts/check-live.mjs https://the-site` : the published site and API, from outside.
- `node scripts/stress-live.mjs https://the-site` : bad input, wrong methods, bursts, twenty seconds of steady reading.

## The layer

A second ledger over Solana for payments between one-time addresses, with no fee and no minimum.
The rules are in `core/layer.mjs` (the same file runs in the page and on the server); the operator is in
`server/layer.mjs`; hosted, its blocks live in a private blob store (`server/store-blob.mjs`).

- **Enter**: a Solana transfer to the vault, with the memo `zcd:1:<one-time address>:<hint>`, credits that address.
- **Pay**: an entry signed by a one-time address moves its balance to another one.
- **Exit**: an entry signed by a one-time address asks for its SOL back on Solana. The operator pays it from the
  vault with one transaction (memo `zcw:1:<exit id>`), then seals a receipt.
- Each block hash is written on Solana (memo `zcb:1:<height>:<hash>`).

### RPC

`POST /rpc` (also `/api/layer/rpc`) speaks JSON-RPC 2.0, with no key; `GET /rpc` describes it. The methods are in
`server/rpc.mjs`: `zcc_getLayer`, `zcc_getBlock`, `zcc_getBlocks`, `zcc_getBalance`, `zcc_getNonce`, `zcc_getVault`,
`zcc_getExits`, `zcc_getAnchor`, `zcc_getQuantum`, `zcc_sendEntry` and a few more (`zcc_methods` lists them).

    curl -s https://www.zclassic-cash.com/rpc -H 'content-type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"zcc_getBalance","params":["<one-time address or zcq1…>"]}'

It answers from the layer's own ledger and takes entries signed by their sender. It is not a Solana node.

### The token in the layer

The layer carries one token, $ZCLASSIC, on the same path as SOL (`core/layer.mjs`, entries `tenter`, `tpay`, `texit`, `treceipt`).

- **tenter**: tokens reached the vault's token account on Solana, with the memo `zct:1:<one-time address>:<hint>`; the operator credits the one-time address with what Solana recorded.
- **tpay**: a one-time address pays another in tokens (signed by its key). No fee, and no SOL needed.
- **texit**: a one-time address asks for its tokens back on Solana. The vault's token account pays the wallet's own token account; the key that writes block hashes pays the fee, so the amount arrives whole.
- **treceipt**: the Solana transaction that paid a token exit.

An address uses one counter for everything it signs. The state hash covers the token once a token entry exists; earlier blocks keep their hash.
The tokens inside are in the operator's custody, like the SOL. `node scripts/check-token-mainnet.mjs` asks mainnet to simulate these transactions with the real token; nothing is sent.

### Post-quantum addresses

Inside the layer, SOL can sit behind an address that only a post-quantum signature can move (`core/quantum.mjs`).
The scheme is ML-DSA-65 (FIPS 204), from `@noble/post-quantum`: a 1,952-byte public key, a 3,309-byte signature.

    seed          = 32 random bytes made in the page; the recovery code (zcqkey1…) is these bytes
    (pk, sk)      = ML-DSA-65.keygen(SHA-256(tag ‖ seed))
    address zcq1… = bech32m(SHA-256(tag ‖ pk))

- **lock**: a one-time address moves SOL to a `zcq1` address (signed by the one-time key).
- **qpay**: a `zcq1` address pays another one, or a one-time address (signed with ML-DSA, the public key travels with the entry).
- **qexit**: a `zcq1` address asks for its SOL back on Solana (signed with ML-DSA).

The rules check that the key hashes to the address, then the signature; every replay does it again.
What it does not cover: Solana, the vault, the operator and one-time addresses sign with ed25519; the SOL is still
in the operator's custody; a `zcq1` address is fixed and public, so it hides nothing.

**The layer is custodial.** What it asks you to trust: one operator seals the blocks and holds the key of the vault, an ordinary Solana wallet. It cannot forge a `pay`
or an `exit`; nothing on Solana forces it to pay an exit. Every block is public, and the page replays them all
before it shows a balance. This is not a rollup with proofs.

Running it:

- Local, nothing leaves the machine: `node server/serve.mjs --layer-dev`.
- Hosted: `node scripts/open-layer.mjs` makes the operator secret once (never printed, kept in `data/`, which is
  never published), sets it on the hosted project with a private block store and a clock secret, and prints the
  two public addresses. The vault needs a little SOL to exist on Solana (0.002 is enough); the anchor payer pays
  0.000005 SOL per block hash. A clock calls `/api/layer/tick` once a minute.
