import { afterEach, describe, expect, it, vi } from "vitest";
import { TokenInfoClient } from "../src/tokenFilters.js";

const A = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const B = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

afterEach(() => vi.unstubAllGlobals());

describe("TokenInfoClient.getMany", () => {
  it("batches Jupiter and falls back to DexScreener for unknown mints", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      if (url.includes("jup.ag")) return new Response(JSON.stringify([{ id: A, symbol: "AAA", name: "A token" }]));
      return new Response(JSON.stringify([{ baseToken: { address: B, symbol: "BBB", name: "B token" }, quoteToken: { address: "So11111111111111111111111111111111111111112", symbol: "SOL" }, info: { imageUrl: "https://x/b.png" } }]));
    });
    const m = await new TokenInfoClient().getMany([A, B, A]);
    expect(m.get(A)?.symbol).toBe("AAA");
    expect(m.get(B)?.symbol).toBe("BBB");
    expect(m.get(B)?.icon).toBe("https://x/b.png");
    expect(calls.filter((u) => u.includes("jup.ag"))).toHaveLength(1);
  });

  it("keeps the last known name when both sources fail later", async () => {
    const c = new TokenInfoClient("https://lite-api.jup.ag/tokens/v2", 0);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify([{ id: A, symbol: "AAA" }])));
    await c.getMany([A]);
    vi.stubGlobal("fetch", async () => new Response("rate limited", { status: 429 }));
    expect((await c.getMany([A])).get(A)?.symbol).toBe("AAA");
  });
});
