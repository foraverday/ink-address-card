# Ink Address Card

Paste any Ink chain (57073) address and get an animated Ink Score card:
balance, sent/incoming/total transactions, recent activity, wallet age,
token holdings, NFT collections, score breakdown, copy-ready X post and a
downloadable PNG card. Compare mode for two addresses. No wallet connect,
no login, no quests.

## How it works

- `public/index.html` is the whole page (inline CSS and JS, no build step).
- `api/scan.js` and `api/pulse.js` are Vercel serverless functions.
- `lib/ink.js` holds the data logic. It reads the Ink public RPC
  (`https://rpc-gel.inkonchain.com`) for balance, nonce and first-sent
  block, and Blockscout for counters, transactions, tokens and NFTs.
  ETH price comes from GeckoTerminal with a CoinGecko fallback.
- Results are cached in memory for 60 seconds per address, plus CDN cache
  headers, to save API credits.

## Environment variables

Set these in Vercel (Project Settings, Environment Variables), for
Production, Preview and Development:

```text
BLOCKSCOUT_API_KEY=<your free key from dev.blockscout.com>
OPENSEA_API_KEY=<your free key from opensea.io settings, developer>
```

The keys are read on the server only. The Blockscout key is sent only to
`api.blockscout.com` and the OpenSea key only to `api.opensea.io`, as the
`x-api-key` header. They never appear in the page, client code or logs.
There is no key input anywhere on the site.

With `OPENSEA_API_KEY` set, each NFT collection shown is enriched with its
OpenSea floor price (contract to collection slug, then collection stats),
cached per contract for 10 minutes, and the card shows the total estimated
NFT floor value. Without it, floors are simply omitted, never invented.

Without the key the app still runs: balance, sent count, wallet age and
score basics come from the public RPC, and it tries the keyless Ink
explorer for the rest. Anything it cannot verify is labeled unavailable
instead of being invented. Incoming count is shown as approximate
(total transactions minus sent).

Optional: `INK_RPC_URL` overrides the public RPC endpoint.

## Deploy on Vercel

1. Push this folder to a GitHub repository.
2. In Vercel, Add New Project and import the repository.
3. Framework preset: Other. No build command, no output directory change.
4. Add the `BLOCKSCOUT_API_KEY` and `OPENSEA_API_KEY` environment variables.
5. Deploy. Every later push to the main branch redeploys automatically.

## Local test

```bash
npx vercel dev
```

Or run the scan logic directly with Node 18+:

```bash
node -e "import('./lib/ink.js').then(async m => console.log(JSON.stringify(await m.scanAddress('0x0000000000000000000000000000000000000000'), null, 2)))"
```

Set `BLOCKSCOUT_API_KEY` in your shell first to test the keyed path.
Never commit a real key; `.env` files are gitignored.
