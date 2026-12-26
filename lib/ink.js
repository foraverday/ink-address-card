// Ink Address Card core logic. Runs server-side only (Vercel functions).
// The Blockscout API key is read from process.env.BLOCKSCOUT_API_KEY and is
// only ever sent to api.blockscout.com. The OpenSea API key is read from
// process.env.OPENSEA_API_KEY and is only ever sent to api.opensea.io.
// Neither key is ever returned to clients.

const CHAIN_ID = 57073;
const RPC_URL = process.env.INK_RPC_URL || "https://rpc-gel.inkonchain.com";
const KEYED_BASE = `https://api.blockscout.com/${CHAIN_ID}`;
const KEYLESS_BASE = "https://explorer.inkonchain.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function isValidAddress(a) {
  return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a.trim());
}

async function fetchJson(url, opts = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal, redirect: "error" });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON (e.g. Cloudflare page) */ }
    return { ok: res.ok, status: res.status, json };
  } finally {
    clearTimeout(t);
  }
}

// ---------- Ink public RPC ----------
let rpcId = 0;
async function rpc(method, params, retries = 2) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const { ok, json } = await fetchJson(RPC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
      }, 12000);
      if (ok && json && "result" in json) return json.result;
      lastErr = new Error(`RPC ${method} failed`);
    } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, 300 * (i + 1)));
  }
  throw lastErr;
}

const hexToBig = (h) => BigInt(h);
const weiToEth = (wei) => Number(wei) / 1e18;

// ---------- Blockscout ----------
async function blockscout(path) {
  const key = process.env.BLOCKSCOUT_API_KEY;
  const attempts = [];
  if (key) attempts.push({ base: KEYED_BASE, key, source: "blockscout" });
  attempts.push({ base: KEYLESS_BASE, key: null, source: "explorer" });
  for (const a of attempts) {
    const url = new URL(`${a.base}/api/v2${path}`);
    if (a.key) url.searchParams.set("apikey", a.key);
    try {
      const { ok, json } = await fetchJson(url.toString(), {
        headers: { "User-Agent": UA, Accept: "application/json" },
      });
      if (ok && json) return { data: json, source: a.source };
    } catch { /* try next source */ }
  }
  return { data: null, source: null };
}

// ---------- OpenSea floor prices (optional, cached) ----------
// Verified against OpenSea docs: GET /api/v2/chain/{chain}/contract/{address}
// returns contract metadata including collection information, and
// GET /api/v2/collections/{slug}/stats returns floor price with its own
// floor_price_symbol. Both require the x-api-key header.
const floorCache = new Map(); // contract -> {at, slug, floorPrice, floorSymbol}
const FLOOR_CACHE_MS = 10 * 60000;

async function openseaFloor(contract) {
  const key = process.env.OPENSEA_API_KEY;
  const empty = { slug: null, floorPrice: null, floorSymbol: null };
  if (!key || !isValidAddress(contract || "")) return empty;
  const cacheKey = contract.toLowerCase();
  const cached = floorCache.get(cacheKey);
  if (cached && Date.now() - cached.at < FLOOR_CACHE_MS) return cached;
  let result = { ...empty };
  try {
    const headers = { "x-api-key": key, Accept: "application/json" };
    const contractR = await fetchJson(
      `https://api.opensea.io/api/v2/chain/ink/contract/${cacheKey}`,
      { headers }, 8000);
    const c = contractR.ok ? contractR.json : null;
    const slug =
      (typeof c?.collection === "string" && c.collection) ||
      c?.collection?.slug || c?.collection?.collection ||
      c?.collection_slug || c?.slug || null;
    if (slug) {
      result.slug = slug;
      const statsR = await fetchJson(
        `https://api.opensea.io/api/v2/collections/${encodeURIComponent(slug)}/stats`,
        { headers }, 8000);
      const total = statsR.ok ? (statsR.json?.total ?? statsR.json) : null;
      const floor = Number(total?.floor_price ?? total?.floorPrice);
      if (Number.isFinite(floor) && floor > 0) {
        result.floorPrice = floor;
        result.floorSymbol = total?.floor_price_symbol || total?.floorPriceSymbol || "ETH";
      }
    }
  } catch { /* floor stays null, never invented */ }
  floorCache.set(cacheKey, { at: Date.now(), ...result });
  return result;
}

// ---------- ETH price (keyless, cached) ----------
let priceCache = { value: null, at: 0 };
export async function ethPriceUsd() {
  if (priceCache.value && Date.now() - priceCache.at < 60000) return priceCache.value;
  const sources = [
    async () => {
      const { ok, json } = await fetchJson(
        "https://api.geckoterminal.com/api/v2/simple/networks/eth/token_price/0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
        { headers: { Accept: "application/json" } }, 8000);
      const p = ok && json?.data?.attributes?.token_prices;
      const v = p && Number(Object.values(p)[0]);
      return v > 0 ? v : null;
    },
    async () => {
      const { ok, json } = await fetchJson(
        "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd",
        { headers: { Accept: "application/json" } }, 8000);
      const v = ok && Number(json?.ethereum?.usd);
      return v > 0 ? v : null;
    },
  ];
  for (const s of sources) {
    try {
      const v = await s();
      if (v) { priceCache = { value: v, at: Date.now() }; return v; }
    } catch { /* next */ }
  }
  return priceCache.value; // may be null
}

// ---------- First sent transaction (RPC binary search on nonce) ----------
async function firstSentAt(address, latestBlock, nonce) {
  if (!nonce || nonce === 0) return null;
  let lo = 0, hi = latestBlock;
  // Invariant: nonce at hi > 0. Find first block where nonce > 0.
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const n = Number(hexToBig(await rpc("eth_getTransactionCount", [address, "0x" + mid.toString(16)])));
    if (n > 0) hi = mid; else lo = mid + 1;
  }
  const block = await rpc("eth_getBlockByNumber", ["0x" + lo.toString(16), false]);
  if (!block) return null;
  return { block: lo, timestamp: new Date(Number(hexToBig(block.timestamp)) * 1000).toISOString() };
}

// ---------- Score ----------
function scoreParts(s) {
  const log = (v, full) => Math.min(Math.log10(v + 1) / Math.log10(full + 1), 1);
  const parts = [
    { key: "sent", label: "Transactions sent", max: 250, value: Math.round(log(s.sent ?? 0, 10000) * 250) },
    { key: "incoming", label: "Incoming activity", max: 150, value: Math.round(log(s.incomingApprox ?? s.sampleIncoming ?? 0, 1000) * 150) },
    { key: "age", label: "Wallet age", max: 200, value: Math.round(Math.min((s.walletAgeDays ?? 0) / 365, 1) * 200) },
    { key: "balance", label: "ETH balance", max: 100, value: Math.round(log(s.balanceUsd ?? 0, 10000) * 100) },
    { key: "tokens", label: "Tokens held", max: 100, value: Math.round(Math.min((s.tokenCount ?? 0) / 10, 1) * 100) },
    { key: "nfts", label: "NFT collections", max: 100, value: Math.round(Math.min((s.nftCollectionCount ?? 0) / 5, 1) * 100) },
    { key: "recent", label: "Recent activity", max: 100, value: Math.round(Math.min((s.recent30d ?? 0) / 50, 1) * 100) },
  ];
  const total = parts.reduce((a, p) => a + p.value, 0);
  const title =
    total >= 950 ? "Ink Legend" :
    total >= 850 ? "Ink OG" :
    total >= 700 ? "Ink Power User" :
    total >= 550 ? "Ink Regular" :
    total >= 400 ? "Ink Explorer" :
    total >= 250 ? "Ink Sprout" :
    total >= 100 ? "Fresh Ink" : "New Drop";
  return { total, max: 1000, title, parts };
}

// ---------- Scan ----------
const scanCache = new Map(); // address -> {at, data}
const CACHE_MS = 60000;

export async function scanAddress(rawAddress) {
  const address = rawAddress.trim().toLowerCase();
  const cached = scanCache.get(address);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.data;

  const unavailable = [];

  const [balanceHex, nonceHex, code, latestHex, countersR, txsR, nftR, tokensR, price] =
    await Promise.all([
      rpc("eth_getBalance", [address, "latest"]).catch(() => null),
      rpc("eth_getTransactionCount", [address, "latest"]).catch(() => null),
      rpc("eth_getCode", [address, "latest"]).catch(() => null),
      rpc("eth_blockNumber", []).catch(() => null),
      blockscout(`/addresses/${address}/counters`),
      blockscout(`/addresses/${address}/transactions`),
      blockscout(`/addresses/${address}/nft/collections`),
      blockscout(`/addresses/${address}/token-balances`),
      ethPriceUsd(),
    ]);

  const balanceEth = balanceHex != null ? weiToEth(hexToBig(balanceHex)) : null;
  const sent = nonceHex != null ? Number(hexToBig(nonceHex)) : null;
  const isContract = code != null ? code !== "0x" : null;
  const latestBlock = latestHex != null ? Number(hexToBig(latestHex)) : null;
  if (balanceEth == null) unavailable.push("balance");

  const counters = countersR.data;
  const totalTx = counters ? Number(counters.transactions_count) : null;
  const tokenTransfers = counters ? Number(counters.token_transfers_count) : null;
  if (!counters) unavailable.push("total transactions");
  const incomingApprox =
    totalTx != null && sent != null ? Math.max(totalTx - sent, 0) : null;

  // Recent transactions sample
  let recent = [], sampleIncoming = 0, sampleOutgoing = 0, sampleSelf = 0, recent30d = 0;
  const txItems = txsR.data?.items;
  if (Array.isArray(txItems)) {
    const cutoff = Date.now() - 30 * 86400000;
    recent = txItems.slice(0, 50).map((tx) => {
      const from = (tx.from?.hash || "").toLowerCase();
      const to = (tx.to?.hash || "").toLowerCase();
      const direction = from === address && to === address ? "self" : from === address ? "out" : "in";
      if (direction === "in") sampleIncoming++;
      else if (direction === "out") sampleOutgoing++;
      else sampleSelf++;
      const ts = tx.timestamp || null;
      if (ts && new Date(ts).getTime() >= cutoff) recent30d++;
      return {
        hash: tx.hash,
        timestamp: ts,
        direction,
        counterparty: direction === "out" ? to : from,
        valueEth: tx.value != null ? weiToEth(BigInt(tx.value)) : null,
        method: tx.method || null,
        status: tx.status || null,
      };
    });
  } else unavailable.push("recent transactions");

  const lastActiveAt = recent.length ? recent[0].timestamp : null;

  // Activity buckets from the sampled transactions
  let activity = [];
  const times = recent.map((r) => r.timestamp && new Date(r.timestamp).getTime()).filter(Boolean);
  if (times.length) {
    const min = Math.min(...times), max = Math.max(...times);
    const span = Math.max(max - min, 86400000);
    const buckets = 12;
    activity = Array.from({ length: buckets }, (_, i) => ({
      start: new Date(min + (span * i) / buckets).toISOString(),
      count: 0,
    }));
    for (const t of times) {
      const i = Math.min(Math.floor(((t - min) / span) * buckets), buckets - 1);
      activity[i].count++;
    }
  }

  // Tokens
  let tokens = [], tokenCount = null;
  if (Array.isArray(tokensR.data)) {
    const held = tokensR.data
      .filter((t) => t.token?.type === "ERC-20" && t.value && BigInt(t.value) > 0n)
      .map((t) => {
        const decimals = Number(t.token.decimals ?? 18);
        const amount = Number(BigInt(t.value)) / 10 ** decimals;
        const rate = t.token.exchange_rate ? Number(t.token.exchange_rate) : null;
        return {
          name: t.token.name || "Unknown",
          symbol: t.token.symbol || "?",
          address: t.token.address_hash || null,
          icon: t.token.icon_url || null,
          amount,
          usd: rate ? amount * rate : null,
        };
      })
      .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || b.amount - a.amount);
    tokenCount = held.length;
    tokens = held.slice(0, 12);
  } else unavailable.push("token holdings");

  // NFT collections
  let nfts = [], nftCollectionCount = null, nftHasMore = false;
  if (Array.isArray(nftR.data?.items)) {
    nftHasMore = Boolean(nftR.data.next_page_params);
    nftCollectionCount = nftR.data.items.length;
    nfts = nftR.data.items.slice(0, 12).map((c) => ({
      name: c.token?.name || "Unknown collection",
      symbol: c.token?.symbol || null,
      address: c.token?.address_hash || null,
      amount: c.amount != null ? Number(c.amount) : null,
      image:
        c.token_instances?.[0]?.image_url ||
        c.token_instances?.[0]?.metadata?.image ||
        c.token?.icon_url ||
        null,
      floorPrice: null,
      floorSymbol: null,
      openseaSlug: null,
    }));
    // Enrich only the collections shown, in parallel, cached per contract.
    await Promise.all(nfts.map(async (n) => {
      const f = await openseaFloor(n.address);
      n.floorPrice = f.floorPrice;
      n.floorSymbol = f.floorSymbol;
      n.openseaSlug = f.slug;
    }));
  } else unavailable.push("NFT collections");

  // Estimated NFT floor value, ETH floors only, shown collections only.
  let nftFloorValueEth = null;
  for (const n of nfts) {
    if (n.floorPrice != null && (n.floorSymbol || "ETH").toUpperCase() === "ETH" && n.amount != null) {
      nftFloorValueEth = (nftFloorValueEth ?? 0) + n.floorPrice * n.amount;
    }
  }

  // First sent / wallet age via RPC
  let firstSent = null;
  if (sent != null && latestBlock != null && sent > 0) {
    try { firstSent = await firstSentAt(address, latestBlock, sent); }
    catch { unavailable.push("first activity"); }
  }
  const walletAgeDays = firstSent
    ? Math.max(Math.floor((Date.now() - new Date(firstSent.timestamp).getTime()) / 86400000), 0)
    : null;

  const balanceUsd = balanceEth != null && price ? balanceEth * price : null;

  const score = scoreParts({
    sent, incomingApprox, sampleIncoming, walletAgeDays, balanceUsd,
    tokenCount, nftCollectionCount, recent30d,
  });

  const data = {
    address,
    chainId: CHAIN_ID,
    isContract,
    balanceEth,
    balanceUsd,
    ethPriceUsd: price,
    sent,
    totalTx,
    incomingApprox,
    tokenTransfers,
    sample: { size: recent.length, incoming: sampleIncoming, outgoing: sampleOutgoing, self: sampleSelf },
    recent,
    activity,
    tokens,
    tokenCount,
    nfts,
    nftCollectionCount,
    nftHasMore,
    nftFloorValueEth,
    nftFloorValueUsd: nftFloorValueEth != null && price ? nftFloorValueEth * price : null,
    firstSentAt: firstSent?.timestamp ?? null,
    lastActiveAt,
    walletAgeDays,
    score,
    unavailable,
    scannedAt: new Date().toISOString(),
  };
  scanCache.set(address, { at: Date.now(), data });
  return data;
}

export async function networkPulse() {
  const [blockHex, price] = await Promise.all([
    rpc("eth_blockNumber", []).catch(() => null),
    ethPriceUsd(),
  ]);
  let blockTimestamp = null;
  if (blockHex) {
    const block = await rpc("eth_getBlockByNumber", [blockHex, false]).catch(() => null);
    if (block) blockTimestamp = new Date(Number(hexToBig(block.timestamp)) * 1000).toISOString();
  }
  return {
    chainId: CHAIN_ID,
    blockNumber: blockHex ? Number(hexToBig(blockHex)) : null,
    blockTimestamp,
    ethPriceUsd: price,
  };
}
