// Shared JSON-RPC helper for the pilot chain scripts.
// RPC comes from SOLANA_RPC_URL (on the server: the Helius URL). The URL is never printed.
export const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
export const rpcHost = () => new URL(RPC).host;

export async function rpc(method, params, tries = 14) {
  for (let i = 0; i < tries; i++) {
    const j = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    })
      .then((r) => r.json())
      .catch(() => ({ error: 1 }));
    if (!j.error && j.result !== undefined) return j.result;
    await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
  }
  throw new Error(`rpc ${method} failed`);
}

// All signatures of an address from now back to `sinceSec` (oldest first).
export async function signaturesSince(address, sinceSec) {
  let before;
  const sigs = [];
  for (;;) {
    const s = await rpc("getSignaturesForAddress", [address, { limit: 1000, ...(before ? { before } : {}) }]);
    sigs.push(...s);
    if (s.length < 1000 || s.at(-1).blockTime < sinceSec) break;
    before = s.at(-1).signature;
  }
  return sigs.filter((s) => s.blockTime >= sinceSec).reverse();
}

// Run `fn` over items with `n` workers.
export async function pool(items, n, fn) {
  let k = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      for (;;) {
        const i = k++;
        if (i >= items.length) return;
        await fn(items[i], i);
      }
    }),
  );
}
