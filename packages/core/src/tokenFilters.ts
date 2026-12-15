/**
 * LP Agent "Settings > Security" token filters, applied before a position is
 * opened or copied: Jupiter Organic Score, minimum market cap, minimum 24h
 * volume, minimum holders, and a blacklist. Data comes from Jupiter's token API
 * (the same source as LP Agent's organic score).
 */
export interface TokenInfo {
  mint: string;
  symbol: string | null;
  name?: string | null;
  icon?: string | null;
  decimals?: number | null;
  organicScore: number | null;
  mcapUsd: number | null;
  volume24hUsd: number | null;
  holders: number | null;
  usdPrice: number | null;
  createdAt: Date | null;
}

export interface TokenFilters {
  minOrganicScore: number | null;
  minMarketCapUsd: number | null;
  min24hVolumeUsd: number | null;
  minHolders: number | null;
  minTokenAgeHours: number | null;
  blacklist: string[];
}

export type FilterResult = { ok: true } | { ok: false; reason: "token_blacklisted" | "token_filter"; detail: string };

export function checkTokenFilters(t: TokenInfo, f: TokenFilters, now = new Date()): FilterResult {
  if (f.blacklist.includes(t.mint)) return { ok: false, reason: "token_blacklisted", detail: t.mint };
  const below = (name: string, v: number | null, min: number | null) =>
    min !== null && min > 0 && (v === null || v < min) ? `${name} ${v === null ? "bilinmiyor" : Math.round(v).toLocaleString("en-US")} < ${min.toLocaleString("en-US")}` : null;
  const ageH = t.createdAt ? (now.getTime() - t.createdAt.getTime()) / 3_600_000 : null;
  const fail =
    below("organic score", t.organicScore, f.minOrganicScore) ??
    below("market cap $", t.mcapUsd, f.minMarketCapUsd) ??
    below("24s hacim $", t.volume24hUsd, f.min24hVolumeUsd) ??
    below("holder", t.holders, f.minHolders) ??
    below("yaş (saat)", ageH, f.minTokenAgeHours);
  return fail ? { ok: false, reason: "token_filter", detail: fail } : { ok: true };
}

/** Jupiter token API client with a short cache (filters run on every copied open). */
export class TokenInfoClient {
  private cache = new Map<string, { at: number; info: TokenInfo }>();
  constructor(
    readonly baseUrl = "https://lite-api.jup.ag/tokens/v2",
    readonly ttlMs = 5 * 60_000,
    readonly dexUrl = "https://api.dexscreener.com/tokens/v1/solana",
  ) {}

  /** Symbol/name/icon seen once never change: kept even after the TTL so a failed refresh still names the token. */
  private names = new Map<string, { symbol: string; name: string | null; icon: string | null }>();

  async get(mint: string): Promise<TokenInfo> {
    const hit = this.cache.get(mint);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.info;
    const res = await fetch(`${this.baseUrl}/search?query=${mint}`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`jupiter tokens HTTP ${res.status}`);
    const list = (await res.json()) as Array<Record<string, any>>;
    const t = list.find((x) => x.id === mint);
    const info = t ? parseJupToken(t) : this.unknown(mint);
    this.remember(info);
    return info;
  }

  /**
   * Many tokens at once (position lists): Jupiter search in batches of 50, then
   * DexScreener for any mint Jupiter does not know (dead / delisted memecoins),
   * then the last name ever seen. Never throws; unknown mints get symbol null.
   */
  async getMany(mints: string[]): Promise<Map<string, TokenInfo>> {
    const out = new Map<string, TokenInfo>();
    const need: string[] = [];
    for (const m of new Set(mints.filter(Boolean))) {
      const hit = this.cache.get(m);
      if (hit && Date.now() - hit.at < this.ttlMs && hit.info.symbol) out.set(m, hit.info);
      else need.push(m);
    }
    for (let i = 0; i < need.length; i += 50) {
      const chunk = need.slice(i, i + 50);
      try {
        const res = await fetch(`${this.baseUrl}/search?query=${chunk.join(",")}`, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) continue;
        for (const t of (await res.json()) as Array<Record<string, any>>) {
          if (!chunk.includes(t.id)) continue;
          const info = parseJupToken(t);
          this.remember(info);
          out.set(info.mint, info);
        }
      } catch {
        /* fall through to DexScreener */
      }
    }
    const missing = need.filter((m) => !out.get(m)?.symbol);
    for (let i = 0; i < missing.length; i += 30) {
      const chunk = missing.slice(i, i + 30);
      try {
        const res = await fetch(`${this.dexUrl}/${chunk.join(",")}`, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) continue;
        for (const pair of (await res.json()) as Array<Record<string, any>>) {
          for (const side of [pair.baseToken, pair.quoteToken]) {
            const m = side?.address;
            if (!m || !chunk.includes(m) || out.get(m)?.symbol || !side.symbol) continue;
            const prev = out.get(m) ?? this.unknown(m);
            const info: TokenInfo = { ...prev, symbol: String(side.symbol), name: side.name ?? prev.name ?? null, icon: prev.icon ?? (side === pair.baseToken && typeof pair.info?.imageUrl === "string" ? pair.info.imageUrl : null) };
            this.remember(info);
            out.set(m, info);
          }
        }
      } catch {
        /* names below */
      }
    }
    for (const m of need) {
      if (out.get(m)?.symbol) continue;
      const known = this.names.get(m);
      out.set(m, known ? { ...(out.get(m) ?? this.unknown(m)), ...known } : (out.get(m) ?? this.unknown(m)));
    }
    return out;
  }

  private unknown(mint: string): TokenInfo {
    const n = this.names.get(mint);
    return { mint, symbol: n?.symbol ?? null, name: n?.name ?? null, icon: n?.icon ?? null, organicScore: null, mcapUsd: null, volume24hUsd: null, holders: null, usdPrice: null, createdAt: null };
  }

  private remember(info: TokenInfo) {
    this.cache.set(info.mint, { at: Date.now(), info });
    if (info.symbol) this.names.set(info.mint, { symbol: info.symbol, name: info.name ?? null, icon: info.icon ?? null });
    if (this.cache.size > 20_000) this.cache.clear();
  }
}

function parseJupToken(t: Record<string, any>): TokenInfo {
  return {
    mint: String(t.id),
    symbol: t.symbol ?? null,
    name: t.name ?? null,
    icon: typeof t.icon === "string" ? t.icon : null,
    decimals: typeof t.decimals === "number" ? t.decimals : null,
    organicScore: typeof t.organicScore === "number" ? t.organicScore : null,
    mcapUsd: typeof t.mcap === "number" ? t.mcap : null,
    volume24hUsd: t.stats24h ? (t.stats24h.buyVolume ?? 0) + (t.stats24h.sellVolume ?? 0) : null,
    holders: typeof t.holderCount === "number" ? t.holderCount : null,
    usdPrice: typeof t.usdPrice === "number" ? t.usdPrice : null,
    createdAt: t.firstPool?.createdAt ? new Date(t.firstPool.createdAt) : t.createdAt ? new Date(t.createdAt) : null,
  };
}
