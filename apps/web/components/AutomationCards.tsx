"use client";

import { useState, type ReactNode } from "react";
import { SELL_STYLES, type SellStyle } from "@/lib/format";

/** Management mode card in Turkish (user request); the rest of the site keeps the English terms. */
const MODE_TR_TR: Record<ManagementMode, string> = {
  staged_flip: "Kademeli flip",
  bottom_flip: "Dipte flip",
  precision_hybrid: "Hassas hibrit (yeniden şekillendirme)",
  mirror: "Sadece izle",
};
const SELL_STYLE_TR: Record<SellStyle, string> = {
  above_price: "Fiyatın hemen üstü",
  ladder: "Merdiven",
  stack_to_entry: "Girişe kadar yay",
  stretch_past_entry: "Girişin ötesine uzat",
};
import type { ManagementMode } from "@/lib/types";

/**
 * One look for every automation setting (HawkFi "Configure" style): a card per rule with an on/off mark,
 * a short code, the name, a one-line summary and a "+" that opens its settings. Each card carries a
 * Turkish explanation. Values are in UI units (%, minutes, bins).
 */
export type ArMode = "off" | "up" | "down" | "both";
export type Shape = "spot" | "curve" | "bid_ask";

export interface AutoConfig {
  mode: ManagementMode;
  flipThresholdPct: number;
  sellStyle: SellStyle;
  reshapeBins: number;
  compoundMinutes: number | null;
  /** Fees are claimed and sold to SOL into the wallet (Auto-accumulate) instead of compounded. Same interval. */
  accumulateFees: boolean;
  arMode: ArMode;
  arBufferBins: number;
  arCooldownMinutes: number;
  arShape: Shape;
  takeProfitPct: number | null;
  stopLossPct: number | null;
  trailingStopPct: number | null;
  slBouncePct: number | null;
  hardStopPct: number | null;
  oorAboveMinutes: number | null;
}

export const AR_MODES: Array<{ id: Exclude<ArMode, "off">; name: string }> = [
  { id: "up", name: "Up only" },
  { id: "down", name: "Down only" },
  { id: "both", name: "Up or Down" },
];
const SHAPES: Array<{ id: Shape; name: string }> = [
  { id: "bid_ask", name: "Bid-Ask" },
  { id: "spot", name: "Spot" },
  { id: "curve", name: "Curve" },
];

type Patch = (p: Partial<AutoConfig>) => void;

interface CardDef {
  code: string;
  name: string;
  desc: string;
  on: (v: AutoConfig) => boolean;
  toggle: (v: AutoConfig, on: boolean) => Partial<AutoConfig>;
  summary: (v: AutoConfig) => string;
  body: (v: AutoConfig, set: Patch) => ReactNode;
  group: "management" | "exits";
}

const pct = (v: number | null) => (v === null ? "" : `%${v}`);

const CARDS: CardDef[] = [
  {
    code: "MG",
    name: "Yönetim modu",
    group: "management",
    desc: "Pozisyonun hangi stratejiyle yönetileceği. Kademeli flip: fiyat eşik kadar düşünce token'a dönen kısım fiyatın üstüne taşınır, fiyat geri gelince SOL tekrar alta konur. Dipte flip: aralığın tamamı token olunca hepsi fiyatın üstüne konur. Kapalı = sadece izlenir.",
    on: (v) => v.mode !== "mirror",
    toggle: (_v, on) => ({ mode: on ? "staged_flip" : "mirror" }),
    summary: (v) => `${MODE_TR_TR[v.mode]}${v.mode === "staged_flip" || v.mode === "bottom_flip" ? ` · %${v.flipThresholdPct}` : v.mode === "precision_hybrid" ? ` · ${v.reshapeBins} bin` : ""}`,
    body: (v, set) => (
      <>
        <label className="field">
          Mod
          <select value={v.mode} onChange={(e) => set({ mode: e.target.value as ManagementMode })}>
            {(["staged_flip", "bottom_flip", "precision_hybrid", "mirror"] as const).map((x) => <option key={x} value={x}>{MODE_TR_TR[x]}</option>)}
          </select>
        </label>
        {(v.mode === "staged_flip" || v.mode === "bottom_flip") && (
          <>
            <label className="field">
              Flip eşiği (%)
              <input type="number" min={1} max={90} step="0.5" value={v.flipThresholdPct} onChange={(e) => set({ flipThresholdPct: Number(e.target.value) || 10 })} />
              <span className="hint">Fiyat girişten (ya da son flip'ten) bu kadar düşünce flip yapılır.</span>
            </label>
            <label className="field">
              Satış stili
              <select value={v.sellStyle} onChange={(e) => set({ sellStyle: e.target.value as SellStyle })}>{SELL_STYLES.map((x) => <option key={x.id} value={x.id}>{SELL_STYLE_TR[x.id]}</option>)}</select>
              <span className="hint">{SELL_STYLES.find((x) => x.id === v.sellStyle)?.hint}</span>
            </label>
          </>
        )}
        {v.mode === "precision_hybrid" && <div className="hint">Hassas hibrit seçili: ayarı RL (Reshape liquidity) kartında.</div>}
      </>
    ),
  },
  {
    code: "RL",
    name: "Reshape liquidity",
    group: "management",
    desc: "Aralık sabit kalır; fiyat belirli sayıda bin kayınca likidite yeni fiyatın etrafına %50 Spot + %50 Bid-Ask olarak yeniden dağıtılır (Precision Hybrid). Açıkken flip yapılmaz; ikisi aynı anda çalışmaz.",
    on: (v) => v.mode === "precision_hybrid",
    toggle: (_v, on) => ({ mode: on ? "precision_hybrid" : "staged_flip" }),
    summary: (v) => (v.mode === "precision_hybrid" ? `${v.reshapeBins} bin` : ""),
    body: (v, set) => (
      <label className="field">
        Allowed bin movement
        <input type="number" min={1} max={51} value={v.reshapeBins} onChange={(e) => set({ reshapeBins: Math.min(51, Math.max(1, Math.round(Number(e.target.value) || 12))) })} />
        <span className="hint">Fiyat son şekillendirmeden bu kadar bin kayınca yeniden dağıtılır (1–51).</span>
      </label>
    ),
  },
  {
    code: "AR",
    name: "Auto-rebalance",
    group: "management",
    desc: "Fiyat aralığın dışına çıkınca bütün aralık fiyatın geldiği yere taşınır; genişlik aynı kalır, swap yapılmaz. Up: fiyat üstten çıkınca SOL yeni fiyatın hemen altına konur. Down: alttan çıkınca token yeni fiyatın hemen üstüne konur.",
    on: (v) => v.arMode !== "off",
    toggle: (_v, on) => ({ arMode: on ? "up" : "off" }),
    summary: (v) => (v.arMode === "off" ? "" : `${AR_MODES.find((m) => m.id === v.arMode)?.name}${v.arCooldownMinutes ? ` · ${v.arCooldownMinutes} dk` : ""}`),
    body: (v, set) => (
      <>
        <label className="field">
          Direction
          <select value={v.arMode === "off" ? "up" : v.arMode} onChange={(e) => set({ arMode: e.target.value as ArMode })}>{AR_MODES.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
        </label>
        <label className="field">
          Buffer (bins)
          <input type="number" min={0} max={100} value={v.arBufferBins} onChange={(e) => set({ arBufferBins: Math.min(100, Math.max(0, Math.round(Number(e.target.value) || 0))) })} />
          <span className="hint">Fiyat aralığın bu kadar bin dışına çıkmadan taşınmaz. 0 = hemen.</span>
        </label>
        <label className="field">
          Cooldown (dk)
          <input type="number" min={0} max={1440} value={v.arCooldownMinutes} onChange={(e) => set({ arCooldownMinutes: Math.min(1440, Math.max(0, Number(e.target.value) || 0)) })} />
          <span className="hint">Pozisyondaki son işlemden sonra bu kadar beklenir. Her taşıma birkaç işlem ücreti ve rent demektir.</span>
        </label>
        <label className="field">
          Shape
          <select value={v.arShape} onChange={(e) => set({ arShape: e.target.value as Shape })}>{SHAPES.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
          <span className="hint">Taşındıktan sonraki likidite şekli.</span>
        </label>
      </>
    ),
  },
  {
    code: "AC",
    name: "Auto-compound",
    group: "management",
    desc: "Biriken fee'ler bu aralıkla claim edilip pozisyona geri eklenir. Fee'ler işlem ücretine değmeyecek kadar azsa beklenir. Auto-accumulate ile aynı anda açık olamaz.",
    on: (v) => v.compoundMinutes !== null && !v.accumulateFees,
    toggle: (v, on) => (on ? { compoundMinutes: v.compoundMinutes ?? 60, accumulateFees: false } : { compoundMinutes: null }),
    summary: (v) => (v.compoundMinutes === null ? "" : `${v.compoundMinutes} dk`),
    body: (v, set) => (
      <label className="field">
        Interval (dk)
        <input type="number" min={5} value={v.compoundMinutes ?? 60} onChange={(e) => set({ compoundMinutes: Math.max(5, Math.round(Number(e.target.value) || 60)) })} />
      </label>
    ),
  },
  {
    code: "AA",
    name: "Auto-accumulate Fees",
    group: "management",
    desc: "Biriken fee'ler bu aralıkla claim edilir, token fee'leri SOL'e satılır ve SOL bot cüzdanında birikir (pozisyona eklenmez). Auto-compound ile aynı anda açık olamaz.",
    on: (v) => v.compoundMinutes !== null && v.accumulateFees,
    toggle: (v, on) => (on ? { compoundMinutes: v.compoundMinutes ?? 60, accumulateFees: true } : { compoundMinutes: null, accumulateFees: false }),
    summary: (v) => (v.compoundMinutes === null ? "" : `${v.compoundMinutes} dk · SOL`),
    body: (v, set) => (
      <label className="field">
        Interval (dk)
        <input type="number" min={5} value={v.compoundMinutes ?? 60} onChange={(e) => set({ compoundMinutes: Math.max(5, Math.round(Number(e.target.value) || 60)) })} />
      </label>
    ),
  },
  {
    code: "TP",
    name: "Take Profit",
    group: "exits",
    desc: "Pozisyonun kârı (claim edilen fee'ler dahil) bu yüzdeye ulaşınca pozisyon kapatılır ve token SOL'e çevrilir.",
    on: (v) => v.takeProfitPct !== null,
    toggle: (_v, on) => ({ takeProfitPct: on ? 10 : null }),
    summary: (v) => pct(v.takeProfitPct),
    body: (v, set) => (
      <label className="field">
        Take profit (%)
        <input type="number" min={0.1} step="0.5" value={v.takeProfitPct ?? 10} onChange={(e) => set({ takeProfitPct: Number(e.target.value) > 0 ? Number(e.target.value) : null })} />
      </label>
    ),
  },
  {
    code: "SL",
    name: "Stop Loss",
    group: "exits",
    desc: "Zarar bu yüzdeye inince pozisyon kapatılır. İstersen hemen satmak yerine dipten bir tepki beklenir (Stop after bounce); Hard stop ise beklemeden kapatır.",
    on: (v) => v.stopLossPct !== null,
    toggle: (_v, on) => ({ stopLossPct: on ? 10 : null, ...(on ? {} : { slBouncePct: null, hardStopPct: null }) }),
    summary: (v) => `${pct(v.stopLossPct)}${v.slBouncePct ? ` · bounce ${v.slBouncePct}` : ""}${v.hardStopPct ? ` · hard %${v.hardStopPct}` : ""}`,
    body: (v, set) => (
      <>
        <label className="field">
          Stop loss (%)
          <input type="number" min={0.1} step="0.5" value={v.stopLossPct ?? 10} onChange={(e) => set({ stopLossPct: Number(e.target.value) > 0 ? Number(e.target.value) : null })} />
        </label>
        <NumField label="Stop after bounce (puan)" value={v.slBouncePct} onChange={(x) => set({ slBouncePct: x })} hint="SL'de hemen satma; PnL dipten bu kadar puan toparlanınca kapat. Boş = kapalı." />
        <NumField label="Hard stop (%)" value={v.hardStopPct} onChange={(x) => set({ hardStopPct: x })} hint="Bu zararda beklemeden kapatır; SL'den derin olmalı. Boş = kapalı." />
      </>
    ),
  },
  {
    code: "TS",
    name: "Trailing Stop",
    group: "exits",
    desc: "Pozisyon kâra geçtikten sonra zirve değerinden bu kadar düşerse kapatılır. Kârda değilken Stop Loss geçerlidir.",
    on: (v) => v.trailingStopPct !== null,
    toggle: (_v, on) => ({ trailingStopPct: on ? 5 : null }),
    summary: (v) => pct(v.trailingStopPct),
    body: (v, set) => (
      <label className="field">
        Trailing stop (%)
        <input type="number" min={0.1} step="0.5" value={v.trailingStopPct ?? 5} onChange={(e) => set({ trailingStopPct: Number(e.target.value) > 0 ? Number(e.target.value) : null })} />
      </label>
    ),
  },
  {
    code: "OR",
    name: "Out of range above",
    group: "exits",
    desc: "Fiyat aralığın üstünde (hepsi SOL) bu kadar dakika kalırsa pozisyon kapatılır. Auto-rebalance Up açıksa aralık önce taşınır, bu kural ancak taşınamazsa devreye girer.",
    on: (v) => v.oorAboveMinutes !== null,
    toggle: (_v, on) => ({ oorAboveMinutes: on ? 60 : null }),
    summary: (v) => (v.oorAboveMinutes === null ? "" : `${v.oorAboveMinutes} dk`),
    body: (v, set) => (
      <label className="field">
        Minutes above range
        <input type="number" min={1} value={v.oorAboveMinutes ?? 60} onChange={(e) => set({ oorAboveMinutes: Number(e.target.value) > 0 ? Math.round(Number(e.target.value)) : null })} />
      </label>
    ),
  },
];

function NumField({ label, value, onChange, hint }: { label: string; value: number | null; onChange: (v: number | null) => void; hint?: string }) {
  return (
    <label className="field">
      {label}
      <input type="number" min={0} placeholder="kapalı" value={value ?? ""} onChange={(e) => onChange(e.target.value.trim() === "" || Number(e.target.value) <= 0 ? null : Number(e.target.value))} />
      {hint && <span className="hint">{hint}</span>}
    </label>
  );
}

export function AutomationCards({ value, onChange, groups = ["management", "exits"], disabled }: { value: AutoConfig; onChange: (v: AutoConfig) => void; groups?: Array<"management" | "exits">; disabled?: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const set: Patch = (p) => onChange({ ...value, ...p });
  return (
    <div className="ac-list">
      {CARDS.filter((c) => groups.includes(c.group)).map((c) => {
        const on = c.on(value);
        const isOpen = open === c.code;
        return (
          <div key={c.code} className={`ac-card${isOpen ? " open" : ""}`}>
            <div className="ac-head">
              <button
                type="button"
                className={`ac-state ${on ? "on" : "off"}`}
                aria-label={`${c.name}: ${on ? "açık" : "kapalı"}`}
                title={on ? "Kapat" : "Aç"}
                disabled={disabled}
                onClick={() => {
                  set(c.toggle(value, !on));
                  if (!on) setOpen(c.code);
                }}
              >
                {on ? "✓" : "✕"}
              </button>
              <button type="button" className="ac-title" onClick={() => setOpen(isOpen ? null : c.code)}>
                <span className="ac-code">{c.code}</span>
                <span className="ac-name">{c.name}</span>
                <span className="ac-sum">{on ? c.summary(value) : "Off"}</span>
              </button>
              <button type="button" className="ac-plus" aria-label={isOpen ? "Ayarları kapat" : "Ayarları aç"} onClick={() => setOpen(isOpen ? null : c.code)}>
                {isOpen ? "−" : "+"}
              </button>
            </div>
            <p className="ac-desc">{c.desc}</p>
            {isOpen && (
              <div className="ac-body">
                {!on && <div className="hint">Bu kural kapalı. Açmak için soldaki işarete bas.</div>}
                <fieldset disabled={disabled || !on} className="ac-fields">{c.body(value, set)}</fieldset>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
