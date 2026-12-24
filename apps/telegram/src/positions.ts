import { and, eq, inArray } from "drizzle-orm";
import type { Queue } from "bullmq";
import { ledgerInvested, type ManagementJob } from "@binflip/core";
import { schema, type DbHandle } from "@binflip/db";
import type { Keyboard, Reply } from "./wizard.js";

type Db = DbHandle["db"];
type Pos = typeof schema.positions.$inferSelect;

/**
 * Telegram remote for open positions: /pozlar lists them, a button opens one, and from there
 * claim / compound / decrease / close / TP-SL go through the same management queue as the panel
 * (the executor re-reads the chain before acting). Irreversible actions ask for a confirmation.
 *
 * Callback data (≤ 64 bytes): ps:l (list) · ps:v:<id> (view) · ps:a:<k>:<id>[:bps] (ask) ·
 * ps:ok:<k>:<id>[:bps] (do) · ps:t:<id> (TP/SL menu) · ps:ts:<id>:<tp>:<sl> (set; 0 = off).
 * k: c = close, d = decrease, cl = claim, co = compound.
 */
const OPEN_STATES = ["OPENING", "ACTIVE", "FLIPPING", "CLOSING", "HOLDING"] as const;
const KIND = { c: "close", d: "decrease", cl: "claim", co: "compound" } as const;
type K = keyof typeof KIND;
const MODE_TR: Record<string, string> = { mirror: "Sadece aynala", staged_flip: "Kademeli flip", bottom_flip: "Dipte flip", precision_hybrid: "Precision Hybrid" };

const kb = (rows: Array<Array<[string, string]>>): Keyboard => ({ inline_keyboard: rows.map((r) => r.map(([text, data]) => ({ text, callback_data: data }))) });
const sol = (v: number) => `${v.toFixed(4)} SOL`;
const pct = (v: number | null) => v === null ? "PnL ?" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
const SOL_MINT = "So11111111111111111111111111111111111111112";

export interface PositionView {
  value: number;
  invested: number;
  feesOut: number;
  unclaimed: number;
  /** Taken out by partial removes (null = not measured for older positions: PnL unknown). */
  withdrawn: number | null;
  pnl: number | null;
  pnlPct: number | null;
  inRange: boolean | null;
}

/** Same numbers as the panel: value + withdrawn + fees already taken out (claimed − compounded) − invested. */
export function positionView(p: Pick<Pos, "currentValueSol" | "withdrawnSol" | "depositedSol" | "claimedFeeSol" | "compoundedFeeSol" | "unclaimedFeeSol" | "activeBinId" | "lowerBinId" | "upperBinId">): PositionView {
  const value = Number(p.currentValueSol ?? 0);
  const invested = Number(p.depositedSol) / 1e9;
  const feesOut = Math.max(0, Number(p.claimedFeeSol ?? 0) - Number(p.compoundedFeeSol ?? 0));
  // Chain ledger (the position's own transactions), when synced: same numbers as the panel and LP Agent.
  const L = (p as { ledger?: { in: number; out: number; fee: number; peak?: number } | null }).ledger;
  if (L && L.in > 0) {
    const pnl = value + L.out / 1e9 + L.fee / 1e9 - L.in / 1e9;
    const inRange = p.activeBinId === null || p.lowerBinId === null || p.upperBinId === null ? null : p.activeBinId >= p.lowerBinId && p.activeBinId <= p.upperBinId;
    // Capital really put in (peak net), not Σ in (flips/compounds re-add the same money).
    const capital = ledgerInvested(L) / 1e9;
    // Withdrawn here = what left net of re-adds, so value + withdrawn + fees − invested still equals pnl.
    return { value, invested: capital, feesOut: L.fee / 1e9, unclaimed: Number(p.unclaimedFeeSol ?? 0), withdrawn: L.out / 1e9 - (L.in / 1e9 - capital), pnl, pnlPct: (pnl / capital) * 100, inRange };
  }
  const withdrawn = p.withdrawnSol === null ? null : Number(p.withdrawnSol ?? 0);
  const pnl = withdrawn === null ? null : value + withdrawn + feesOut - invested;
  const inRange = p.activeBinId === null || p.lowerBinId === null || p.upperBinId === null ? null : p.activeBinId >= p.lowerBinId && p.activeBinId <= p.upperBinId;
  return { value, invested, feesOut, unclaimed: Number(p.unclaimedFeeSol ?? 0), withdrawn, pnl, pnlPct: pnl === null ? null : invested > 0 ? (pnl / invested) * 100 : 0, inRange };
}

export class PositionsRemote {
  /** Chats waiting for a typed "TP/SL" answer, with the position they are editing. */
  private awaitingTp = new Map<string, { id: string; at: number }>();
  private symbols = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly management: Queue<ManagementJob>,
    private readonly ownerId: () => Promise<string>,
    private readonly fetchSymbols: (mints: string[]) => Promise<Map<string, string>> = defaultSymbols,
  ) {}

  isCallback(data: string) {
    return data.startsWith("ps:");
  }

  async list(): Promise<Reply> {
    const userId = await this.ownerId();
    const rows = await this.db
      .select()
      .from(schema.positions)
      .where(and(eq(schema.positions.userId, userId), eq(schema.positions.dryRun, false), inArray(schema.positions.state, [...OPEN_STATES])));
    if (!rows.length) return { text: "Açık pozisyon yok." };
    await this.loadSymbols(rows);
    let total = 0, totalPnl = 0;
    const lines = rows.map((p, i) => {
      const v = positionView(p);
      total += v.value;
      totalPnl += v.pnl ?? 0;
      return `${i + 1}) ${this.name(p)} · ${sol(v.value)} · ${pct(v.pnlPct)}${v.inRange === false ? " · ⚠️ aralık dışı" : ""}`;
    });
    return {
      text: [`📂 Açık pozisyonlar (${rows.length})`, ...lines, "", `Toplam değer ${sol(total)} · PnL ${totalPnl >= 0 ? "+" : ""}${totalPnl.toFixed(4)} SOL`, "Yönetmek için pozisyona dokun."].join("\n"),
      keyboard: kb([...rows.map((p, i) => [[`${i + 1}) ${this.name(p)} ${pct(positionView(p).pnlPct)}`, `ps:v:${p.id}`] as [string, string]]), [["🔄 Yenile", "ps:l"]]]),
    };
  }

  /** A typed answer while a TP/SL edit is pending ("15/10", "kapalı"); null = not ours. */
  async onText(chatId: string, text: string): Promise<Reply | null> {
    const w = this.awaitingTp.get(chatId);
    if (!w || Date.now() - w.at > 10 * 60_000) return null;
    const t = text.trim().toLowerCase().replace(/[%\s]/g, "");
    if (t === "kapalı" || t === "kapali" || t === "off") return this.answer(chatId, `ps:ts:${w.id}:0:0`);
    const m = t.match(/^(\d+(?:[.,]\d+)?)\/(\d+(?:[.,]\d+)?)$/);
    if (!m) return { text: "TP/SL için ör. 15/10 yaz (TP %15, SL %10) ya da \"kapalı\". Vazgeçmek için /pozlar." };
    return this.answer(chatId, `ps:ts:${w.id}:${m[1]!.replace(",", ".")}:${m[2]!.replace(",", ".")}`);
  }

  async answer(chatId: string, data: string): Promise<Reply> {
    const [, op, a, b, c] = data.split(":");
    if (op === "l") return this.list();
    const id = op === "v" || op === "t" ? a : op === "ts" ? a : b;
    if (!id) return { text: "Geçersiz seçim." };
    const pos = await this.get(id);
    if (!pos) return { text: "Bu pozisyon artık açık değil.", keyboard: kb([[["📂 Pozisyonlar", "ps:l"]]]) };

    if (op === "v") return this.view(pos);
    if (op === "t") {
      this.awaitingTp.set(chatId, { id: pos.id, at: Date.now() });
      return {
        text: `🎯 ${this.name(pos)} için TP / SL?\nŞu an: ${this.exitsText(pos)}\nHazır seçeneklerden birine bas ya da yaz: ör. 15/10 (TP %15, SL %10), "kapalı".`,
        keyboard: kb([[["TP %10 · SL %10", `ps:ts:${pos.id}:10:10`], ["TP %20 · SL %15", `ps:ts:${pos.id}:20:15`]], [["Kapalı", `ps:ts:${pos.id}:0:0`], ["⬅️ Geri", `ps:v:${pos.id}`]]]),
      };
    }
    if (op === "ts") {
      const tp = Number(b), sl = Number(c);
      if (!(tp >= 0 && tp <= 10_000 && sl >= 0 && sl <= 100)) return { text: "TP 0–10000, SL 0–100 arası olmalı." };
      this.awaitingTp.delete(chatId);
      await this.db
        .update(schema.positions)
        .set({ takeProfitBps: tp > 0 ? Math.round(tp * 100) : null, stopLossBps: sl > 0 ? Math.round(sl * 100) : null, exitRulesSaved: true })
        .where(eq(schema.positions.id, pos.id));
      return this.view((await this.get(pos.id))!, `✅ TP/SL güncellendi: ${tp > 0 ? `TP %${tp}` : "TP kapalı"} · ${sl > 0 ? `SL %${sl}` : "SL kapalı"}`);
    }

    const k = a as K;
    if (!(k in KIND)) return { text: "Bilinmeyen işlem." };
    const bps = k === "d" ? Math.max(1, Math.min(10_000, Number(c ?? 0))) : 10_000;
    if (pos.state !== "ACTIVE") return { text: `Pozisyon şu an ${pos.state}; işlem yapılamaz.`, keyboard: kb([[["🔄 Yenile", `ps:v:${pos.id}`]]]) };
    if (k === "co" && pos.protocol !== "dlmm") return { text: "Compound sadece DLMM pozisyonlarında." };

    if (op === "a") {
      // Claim and compound are harmless; close and decrease ask first.
      if (k === "cl" || k === "co") return this.queue(pos, k, bps);
      const v = positionView(pos);
      const what = k === "c" ? `tamamen kapatılacak (~${sol(v.value)} SOL'e çevrilir)` : `%${bps / 100}'i çekilecek (~${sol((v.value * bps) / 10_000)}), çıkan token SOL'e çevrilir`;
      return {
        text: `⚠️ ${this.name(pos)} ${what}. Emin misin?`,
        keyboard: kb([[["✅ Evet", `ps:ok:${k}:${pos.id}${k === "d" ? `:${bps}` : ""}`], ["❌ Vazgeç", `ps:v:${pos.id}`]]]),
      };
    }
    if (op === "ok") return this.queue(pos, k, bps);
    return { text: "Bilinmeyen işlem." };
  }

  private async queue(pos: Pos, k: K, bps: number): Promise<Reply> {
    const kind: ManagementJob["kind"] = k === "d" && bps >= 10_000 ? "close" : KIND[k];
    const key = `manual_${pos.id}_${kind}_tg${Date.now().toString(36)}`;
    await this.management.add(
      "manage",
      { positionId: pos.id, kind, reason: "manual", activeId: pos.activeBinId ?? 0, manual: true, bps, swapToSol: true },
      { jobId: key, attempts: 1, removeOnComplete: { age: 86_400 } },
    );
    const what = kind === "close" ? "Kapatma" : kind === "decrease" ? `%${bps / 100} azaltma` : kind === "claim" ? "Fee claim (SOL'e)" : "Compound";
    return { text: `⏳ ${what} kuyruğa alındı: ${this.name(pos)}. Bitince bildirim gelecek.`, keyboard: kb([[["🔄 Pozisyon", `ps:v:${pos.id}`], ["📂 Liste", "ps:l"]]]) };
  }

  private async view(p: Pos, note?: string): Promise<Reply> {
    await this.loadSymbols([p]);
    const v = positionView(p);
    const ageH = p.openedAt ? (Date.now() - p.openedAt.getTime()) / 3_600_000 : null;
    const lines = [
      ...(note ? [note, ""] : []),
      `📍 ${this.name(p)} · ${p.protocol === "dlmm" ? "DLMM" : p.protocol === "dlmm_pro" ? "DLMM Pro" : "DAMM V2"}${p.strategy ? ` · ${p.strategy}` : ""}`,
      `Kaynak: ${p.origin === "telegram" ? "Telegram" : p.origin === "panel" ? "Panel" : p.leaderId ? "Kopya" : "Cüzdanda bulundu"}${ageH !== null ? ` · ${ageH < 48 ? `${ageH.toFixed(1)} sa` : `${(ageH / 24).toFixed(1)} g`}` : ""}`,
      `Yatırılan: ${sol(v.invested)}`,
      `Değer: ${sol(v.value)}`,
      v.pnl === null ? "PnL: bilinmiyor (eski kısmi çekimler ölçülmedi)" : `PnL: ${v.pnl >= 0 ? "+" : ""}${v.pnl.toFixed(4)} SOL (${pct(v.pnlPct)})`,
      ...(v.withdrawn ? [`Çekilen: ${v.withdrawn.toFixed(4)} SOL`] : []),
      `Fee: çekilen ${sol(v.feesOut)} · bekleyen ${sol(v.unclaimed)}`,
      v.inRange === null ? null : `Aralık: ${v.inRange ? "✅ içinde" : "⚠️ dışında"} (bin ${p.lowerBinId}…${p.upperBinId}, fiyat ${p.activeBinId})`,
      `Yönetim: ${MODE_TR[p.managementMode] ?? p.managementMode}`,
      `TP/SL: ${this.exitsText(p)}`,
      p.lastManagedAt ? `Son okuma: ${p.lastManagedAt.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })}` : null,
      p.ourPosition ? `https://solscan.io/account/${p.ourPosition}` : null,
    ].filter((l): l is string => l !== null);
    const live = p.state === "ACTIVE";
    return {
      text: lines.join("\n"),
      keyboard: kb([
        [["🔄 Yenile", `ps:v:${p.id}`], ["🎯 TP/SL", `ps:t:${p.id}`]],
        ...(live
          ? ([
              [["💰 Claim", `ps:a:cl:${p.id}`], ...(p.protocol === "dlmm" ? ([["♻️ Compound", `ps:a:co:${p.id}`]] as Array<[string, string]>) : [])],
              [["➖ %25", `ps:a:d:${p.id}:2500`], ["➖ %50", `ps:a:d:${p.id}:5000`], ["❌ Kapat", `ps:a:c:${p.id}`]],
            ] as Array<Array<[string, string]>>)
          : []),
        [["📂 Liste", "ps:l"]],
      ]),
    };
  }

  private exitsText(p: Pos) {
    const f = (bps: number | null) => (bps === null ? "kapalı" : `%${bps / 100}`);
    const st = (p.exitState ?? {}) as { armedLowBps?: number | null };
    return (
      `TP ${f(p.takeProfitBps)} · SL ${f(p.stopLossBps)}` +
      (p.slBounceBps ? ` (dipten +${p.slBounceBps / 100} puan)` : "") +
      (p.hardStopBps ? ` · hard stop %${p.hardStopBps / 100}` : "") +
      (p.trailingStopBps ? ` · trailing %${p.trailingStopBps / 100}` : "") +
      (p.oorAboveMinutes ? ` · aralık üstü ${p.oorAboveMinutes} dk` : "") +
      (typeof st.armedLowBps === "number" ? `\n⚠️ SL kuruldu, en dip %${(st.armedLowBps / 100).toFixed(2)}; tepki bekleniyor` : "")
    );
  }

  private async get(id: string): Promise<Pos | null> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    const userId = await this.ownerId();
    const [p] = await this.db
      .select()
      .from(schema.positions)
      .where(and(eq(schema.positions.id, id), eq(schema.positions.userId, userId), eq(schema.positions.dryRun, false), inArray(schema.positions.state, [...OPEN_STATES])));
    return p ?? null;
  }

  private tokenMint(p: Pos) {
    return p.mintX === SOL_MINT ? p.mintY : p.mintX;
  }

  private name(p: Pos) {
    const m = this.tokenMint(p);
    return `${(m && this.symbols.get(m)) || (m ? m.slice(0, 4) + "…" : p.pool.slice(0, 6) + "…")}/SOL`;
  }

  private async loadSymbols(rows: Pos[]) {
    const need = [...new Set(rows.map((p) => this.tokenMint(p)).filter((m): m is string => !!m && !this.symbols.has(m)))];
    if (!need.length) return;
    const got = await this.fetchSymbols(need).catch(() => new Map<string, string>());
    for (const [k, v] of got) this.symbols.set(k, v);
  }
}

async function defaultSymbols(mints: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const res = await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${mints.slice(0, 50).join(",")}`, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) return out;
  for (const t of (await res.json()) as Array<{ id: string; symbol?: string }>) if (t.symbol) out.set(t.id, t.symbol);
  return out;
}
