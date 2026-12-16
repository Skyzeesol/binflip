import { decodeMeteoraTx } from "@binflip/core";
const R = "https://api.mainnet-beta.solana.com";
const call = async (m, p) => { for (let i = 0; i < 8; i++) { const r = await fetch(R, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) }); if (r.status === 429) { await new Promise(s => setTimeout(s, 1500 * (i + 1))); continue; } return (await r.json()).result; } };
const addr = process.argv[2], n = Number(process.argv[3] ?? 6);
const sigs = await call("getSignaturesForAddress", [addr, { limit: n }]);
for (const s of sigs.reverse()) {
  const tx = await call("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]);
  const d = decodeMeteoraTx(tx).filter((x) => x.protocol === "dlmm");
  const keys = tx.transaction.message.accountKeys;
  console.log(new Date(s.blockTime * 1000).toISOString().slice(11, 19), keys[0].slice(0, 6), s.signature.slice(0, 10), d.map((x) => x.kind === "ix" ? x.name : `${x.name}${x.data.active_bin_id !== undefined ? "@" + x.data.active_bin_id + " " + x.data.old_min_id + ".." + x.data.old_max_id + "→" + x.data.new_min_id + ".." + x.data.new_max_id : ""}`).join(" | "));
}
