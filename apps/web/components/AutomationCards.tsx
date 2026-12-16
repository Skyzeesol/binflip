"use client";

import { useState, type ReactNode } from "react";
import { SELL_STYLES, type SellStyle } from "@/lib/format";
import type { ManagementMode } from "@/lib/types";

/** Automation cards are in Turkish (user request); the rest of the site keeps the English terms. */
export const MODE_TR_TR: Record<ManagementMode, string> = {
  staged_flip: "Kademeli flip",
  bottom_flip: "Dipte flip",
  precision_hybrid: "Hassas hibrit (yeniden şekillendirme)",
  mirror: "Sadece izle",
};
export const SELL_STYLE_TR: Record<SellStyle, string> = {
  above_price: "Fiyatın hemen üstü",
  ladder: "Merdiven",
  stack_to_entry: "Girişe kadar yay",
  stretch_past_entry: "Girişin ötesine uzat",
};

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
  { id: "up", name: "Sadece yukarı" },
  { id: "down", name: "Sadece aşağı" },
  { id: "both", name: "Yukarı ya da aşağı" },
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
              <Rec v="%10">100 bin step'te ≈ 11 bin. Daha küçüğü çok sık flip ve işlem ücreti demek.</Rec>
            </label>
            <label className="field">
              Satış stili
              <select value={v.sellStyle} onChange={(e) => set({ sellStyle: e.target.value as SellStyle })}>{SELL_STYLES.map((x) => <option key={x.id} value={x.id}>{SELL_STYLE_TR[x.id]}</option>)}</select>
              <span className="hint">{SELL_STYLES.find((x) => x.id === v.sellStyle)?.hint}</span>
              <Rec v="Fiyatın hemen üstü">İlk tepkide satar; diğerleri daha büyük yükseliş bekler.</Rec>
            </label>
          </>
        )}
        {v.mode === "precision_hybrid" && <div className="hint">Hassas hibrit seçili: ayarı RL (Likiditeyi yeniden şekillendir) kartında.</div>}
      </>
    ),
  },
  {
    code: "RL",
    name: "Likiditeyi yeniden şekillendir",
    group: "management",
    desc: "Aralık sabit kalır; fiyat belirli sayıda bin kayınca likidite yeni fiyatın etrafına %50 Spot + %50 Bid-Ask olarak yeniden dağıtılır (Precision Hybrid). Açıkken flip yapılmaz; ikisi aynı anda çalışmaz.",
    on: (v) => v.mode === "precision_hybrid",
    toggle: (_v, on) => (on ? { mode: "precision_hybrid", reshapeBins: 34 } : { mode: "staged_flip" }),
    summary: (v) => (v.mode === "precision_hybrid" ? `${v.reshapeBins} bin` : ""),
    body: (v, set) => (
      <label className="field">
        İzin verilen bin kayması
        <input type="number" min={1} max={51} value={v.reshapeBins} onChange={(e) => set({ reshapeBins: Math.min(51, Math.max(1, Math.round(Number(e.target.value) || 34))) })} />
        <span className="hint">Fiyat son şekillendirmeden bu kadar bin kayınca yeniden dağıtılır (1–51).</span>
        <Rec hawk v="34 bin">HawkFi Precision Hybrid modelinin varsayılanı. Küçüğü fiyatı daha sıkı izler ama her şekillendirme bir işlem ücreti.</Rec>
      </label>
    ),
  },
  {
    code: "AR",
    name: "Otomatik aralık taşıma",
    group: "management",
    desc: "Fiyat aralığın dışına çıkınca bütün aralık fiyatın geldiği yere taşınır; genişlik aynı kalır, swap yapılmaz. Up: fiyat üstten çıkınca SOL yeni fiyatın hemen altına konur. Down: alttan çıkınca token yeni fiyatın hemen üstüne konur.",
    on: (v) => v.arMode !== "off",
    // Turned on: HawkFi Heart Attack Ping Pong values (Down only, no buffer, 0 min cooldown, Bid-Ask).
    toggle: (_v, on) => (on ? { arMode: "down", arBufferBins: 0, arCooldownMinutes: 0, arShape: "bid_ask" } : { arMode: "off" }),
    summary: (v) => (v.arMode === "off" ? "" : `${AR_MODES.find((m) => m.id === v.arMode)?.name}${v.arCooldownMinutes ? ` · ${v.arCooldownMinutes} dk` : ""}`),
    body: (v, set) => (
      <>
        <label className="field">
          Yön
          <select value={v.arMode === "off" ? "down" : v.arMode} onChange={(e) => set({ arMode: e.target.value as ArMode })}>{AR_MODES.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
          <Rec hawk v="Sadece aşağı">HawkFi'nin bid-ask flip modeli (Heart Attack Ping Pong) böyle. Hassas hibrit modelinde (Precision Hybrid + Rebalance) Yukarı ya da aşağı.</Rec>
        </label>
        <label className="field">
          Tampon (bin)
          <input type="number" min={0} max={100} value={v.arBufferBins} onChange={(e) => set({ arBufferBins: Math.min(100, Math.max(0, Math.round(Number(e.target.value) || 0))) })} />
          <span className="hint">Fiyat aralığın bu kadar bin dışına çıkmadan taşınmaz. 0 = aralıktan 1 bin çıkınca taşır.</span>
          <Rec hawk v="0 bin">HawkFi'de yukarı/aşağı taşımada tampon yok; fiyat aralıktan çıkınca taşır. Ani iğnede taşımasın istersen 1–2 bin ver.</Rec>
        </label>
        <label className="field">
          Bekleme süresi (dk)
          <input type="number" min={0} max={1440} value={v.arCooldownMinutes} onChange={(e) => set({ arCooldownMinutes: Math.min(1440, Math.max(0, Number(e.target.value) || 0)) })} />
          <span className="hint">Pozisyondaki son işlemden sonra bu kadar beklenir. Her taşıma birkaç işlem ücreti ve rent demektir.</span>
          <Rec hawk v="0 dk">HawkFi modellerinin hepsinde (Heart Attack Ping Pong, Precision Hybrid + Rebalance, HFL) 0 dk. Genel AR sayfasındaki örnek 10 dk; fiyat sınırda gidip geliyorsa masrafı sınırlar.</Rec>
        </label>
        <label className="field">
          Şekil
          <select value={v.arShape} onChange={(e) => set({ arShape: e.target.value as Shape })}>{SHAPES.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
          <span className="hint">Taşındıktan sonraki likidite şekli.</span>
          <Rec hawk v="Bid-Ask">HawkFi'nin bid-ask flip modelinde (Heart Attack Ping Pong) taşıma sonrası şekil.</Rec>
        </label>
      </>
    ),
  },
  {
    code: "AC",
    name: "Otomatik compound",
    group: "management",
    desc: "Biriken fee'ler bu aralıkla claim edilip pozisyona geri eklenir. Fee'ler işlem ücretine değmeyecek kadar azsa beklenir. Fee biriktirme (AA) ile aynı anda açık olamaz.",
    on: (v) => v.compoundMinutes !== null && !v.accumulateFees,
    toggle: (v, on) => (on ? { compoundMinutes: v.compoundMinutes ?? 60, accumulateFees: false } : { compoundMinutes: null }),
    summary: (v) => (v.compoundMinutes === null ? "" : `${v.compoundMinutes} dk`),
    body: (v, set) => (
      <label className="field">
        Aralık (dk)
        <input type="number" min={5} value={v.compoundMinutes ?? 60} onChange={(e) => set({ compoundMinutes: Math.max(5, Math.round(Number(e.target.value) || 60)) })} />
        <Rec v="60 dk">HawkFi'de aralık ayarı yok (koşul sağlanınca yapıyor). Fee'ler en az 0,02 SOL olmadan zaten claim edilmez.</Rec>
      </label>
    ),
  },
  {
    code: "AA",
    name: "Fee'leri SOL olarak biriktir",
    group: "management",
    desc: "Biriken fee'ler bu aralıkla claim edilir, token fee'leri SOL'e satılır ve SOL bot cüzdanında birikir (pozisyona eklenmez). Otomatik compound (AC) ile aynı anda açık olamaz.",
    on: (v) => v.compoundMinutes !== null && v.accumulateFees,
    toggle: (v, on) => (on ? { compoundMinutes: v.compoundMinutes ?? 60, accumulateFees: true } : { compoundMinutes: null, accumulateFees: false }),
    summary: (v) => (v.compoundMinutes === null ? "" : `${v.compoundMinutes} dk · SOL`),
    body: (v, set) => (
      <label className="field">
        Aralık (dk)
        <input type="number" min={5} value={v.compoundMinutes ?? 60} onChange={(e) => set({ compoundMinutes: Math.max(5, Math.round(Number(e.target.value) || 60)) })} />
        <Rec v="60 dk">HawkFi'de aralık ayarı yok (koşul sağlanınca yapıyor). Fee'ler en az 0,02 SOL olmadan zaten claim edilmez.</Rec>
      </label>
    ),
  },
  {
    code: "TP",
    name: "Kâr al",
    group: "exits",
    desc: "Pozisyonun kârı (claim edilen fee'ler dahil) bu yüzdeye ulaşınca pozisyon kapatılır ve token SOL'e çevrilir.",
    on: (v) => v.takeProfitPct !== null,
    toggle: (_v, on) => ({ takeProfitPct: on ? 7 : null }),
    summary: (v) => pct(v.takeProfitPct),
    body: (v, set) => (
      <label className="field">
        Kâr al (%)
        <input type="number" min={0.1} step="0.5" value={v.takeProfitPct ?? 7} onChange={(e) => set({ takeProfitPct: Number(e.target.value) > 0 ? Number(e.target.value) : null })} />
        <Rec hawk v="%7">HawkFi Heart Attack modellerinin varsayılanı (TP:SOL %7) ve Take Profit sayfasındaki örnek.</Rec>
      </label>
    ),
  },
  {
    code: "SL",
    name: "Zarar durdur",
    group: "exits",
    desc: "Zarar bu yüzdeye inince pozisyon kapatılır. İstersen hemen satmak yerine dipten bir tepki beklenir (dipten tepki); kesin zarar durdur ise beklemeden kapatır.",
    on: (v) => v.stopLossPct !== null,
    toggle: (_v, on) => ({ stopLossPct: on ? 20 : null, ...(on ? {} : { slBouncePct: null, hardStopPct: null }) }),
    summary: (v) => `${pct(v.stopLossPct)}${v.slBouncePct ? ` · tepki ${v.slBouncePct}` : ""}${v.hardStopPct ? ` · kesin %${v.hardStopPct}` : ""}`,
    body: (v, set) => (
      <>
        <label className="field">
          Zarar durdur (%)
          <input type="number" min={0.1} step="0.5" value={v.stopLossPct ?? 20} onChange={(e) => set({ stopLossPct: Number(e.target.value) > 0 ? Number(e.target.value) : null })} />
          <Rec hawk v="%20">HawkFi Stop Loss sayfasındaki örnek ve Heart Attack varsayılanı (PnL −%20).</Rec>
        </label>
        <NumField label="Dipten tepki (puan)" value={v.slBouncePct} onChange={(x) => set({ slBouncePct: x })} hint="SL'de hemen satma; PnL dipten bu kadar puan toparlanınca kapat. Boş = kapalı." rec="3" recWhy="Dipte panik satışı yerine küçük bir tepkiyi bekler; büyük çöküşe karşı kesin zarar durdur var." />
        <NumField label="Kesin zarar durdur (%)" value={v.hardStopPct} onChange={(x) => set({ hardStopPct: x })} hint="Bu zararda beklemeden kapatır; SL'den derin olmalı. Boş = kapalı." rec="30" recWhy="SL'nin yaklaşık 2–3 katı: tepki beklerken zararın sınırsız büyümesini önler." />
      </>
    ),
  },
  {
    code: "TS",
    name: "İz süren stop",
    group: "exits",
    desc: "Pozisyon kâra geçtikten sonra zirve değerinden bu kadar düşerse kapatılır. Kârda değilken zarar durdur geçerlidir.",
    on: (v) => v.trailingStopPct !== null,
    toggle: (_v, on) => ({ trailingStopPct: on ? 5 : null }),
    summary: (v) => pct(v.trailingStopPct),
    body: (v, set) => (
      <label className="field">
        İz süren stop (%)
        <input type="number" min={0.1} step="0.5" value={v.trailingStopPct ?? 5} onChange={(e) => set({ trailingStopPct: Number(e.target.value) > 0 ? Number(e.target.value) : null })} />
        <Rec v="%5">Gelen kârın çoğunu korur ama memecoin'in normal dalgalanmasında hemen çıkmaz.</Rec>
      </label>
    ),
  },
  {
    code: "OR",
    name: "Aralık üstünde kapat",
    group: "exits",
    desc: "Fiyat aralığın üstünde (hepsi SOL) bu kadar dakika kalırsa pozisyon kapatılır. Otomatik aralık taşıma (yukarı) açıksa aralık önce taşınır, bu kural ancak taşınamazsa devreye girer.",
    on: (v) => v.oorAboveMinutes !== null,
    toggle: (_v, on) => ({ oorAboveMinutes: on ? 60 : null }),
    summary: (v) => (v.oorAboveMinutes === null ? "" : `${v.oorAboveMinutes} dk`),
    body: (v, set) => (
      <label className="field">
        Aralık üstünde süre (dk)
        <input type="number" min={1} value={v.oorAboveMinutes ?? 60} onChange={(e) => set({ oorAboveMinutes: Number(e.target.value) > 0 ? Math.round(Number(e.target.value)) : null })} />
        <Rec v="60 dk">Fiyatın altından açılan pozisyonlar başta zaten aralığın üstündedir; kısa süre onları erken kapatır.</Rec>
      </label>
    ),
  },
];

/** "Önerilen: X" line under a field: the suggested starting value and, briefly, why. Does not change the saved value. */
export function Rec({ v, hawk, children }: { v: string; hawk?: boolean; children?: ReactNode }) {
  return (
    <span className="hint rec">
      {hawk ? "Önerilen (HawkFi)" : "Önerilen"}: <b>{v}</b>
      {hawk ? null : <> · <i>HawkFi'de karşılığı yok</i></>}
      {children ? <> · {children}</> : null}
    </span>
  );
}

function NumField({ label, value, onChange, hint, rec, recWhy }: { label: string; value: number | null; onChange: (v: number | null) => void; hint?: string; rec?: string; recWhy?: string }) {
  return (
    <label className="field">
      {label}
      <input type="number" min={0} placeholder={rec ? `kapalı · önerilen ${rec}` : "kapalı"} value={value ?? ""} onChange={(e) => onChange(e.target.value.trim() === "" || Number(e.target.value) <= 0 ? null : Number(e.target.value))} />
      {hint && <span className="hint">{hint}</span>}
      {rec && <Rec v={rec}>{recWhy}</Rec>}
    </label>
  );
}

/** One settings card (shared look): on/off mark, code chip, name, summary, "+" for the settings, description. */
export function SettingCard({ code, name, on, onToggle, summary, desc, children, disabled, open, onOpen }: {
  code: string;
  name: string;
  on: boolean;
  onToggle?: (on: boolean) => void;
  summary?: string;
  desc?: ReactNode;
  children?: ReactNode;
  disabled?: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
}) {
  const expandable = !!children;
  const head = () => (expandable ? onOpen(!open) : onToggle?.(!on));
  return (
    <div className={`ac-card${open && expandable ? " open" : ""}`}>
      <div className="ac-head">
        {onToggle ? (
          <button
            type="button"
            className={`ac-state ${on ? "on" : "off"}`}
            aria-label={`${name}: ${on ? "açık" : "kapalı"}`}
            title={on ? "Kapat" : "Aç"}
            disabled={disabled}
            onClick={() => {
              onToggle(!on);
              if (!on && expandable) onOpen(true);
            }}
          >
            {on ? "✓" : "✕"}
          </button>
        ) : (
          <span className="ac-state on" aria-hidden>•</span>
        )}
        <button type="button" className="ac-title" onClick={head} disabled={disabled && !expandable}>
          <span className="ac-code">{code}</span>
          <span className="ac-name">{name}</span>
          <span className="ac-sum">{on ? summary ?? "" : "Kapalı"}</span>
        </button>
        {expandable && (
          <button type="button" className="ac-plus" aria-label={open ? "Ayarları kapat" : "Ayarları aç"} onClick={() => onOpen(!open)}>
            {open ? "−" : "+"}
          </button>
        )}
      </div>
      {desc && <p className="ac-desc">{desc}</p>}
      {open && expandable && (
        <div className="ac-body">
          {onToggle && !on && <div className="hint">Bu kural kapalı. Açmak için soldaki işarete bas.</div>}
          <fieldset disabled={disabled || !on} className="ac-fields">{children}</fieldset>
        </div>
      )}
    </div>
  );
}

export function AutomationCards({ value, onChange, groups = ["management", "exits"], exclude = [], disabled }: { value: AutoConfig; onChange: (v: AutoConfig) => void; groups?: Array<"management" | "exits">; exclude?: string[]; disabled?: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const set: Patch = (p) => onChange({ ...value, ...p });
  return (
    <div className="ac-list">
      {CARDS.filter((c) => groups.includes(c.group) && !exclude.includes(c.code)).map((c) => (
        <SettingCard
          key={c.code}
          code={c.code}
          name={c.name}
          on={c.on(value)}
          onToggle={(on) => set(c.toggle(value, on))}
          summary={c.summary(value)}
          desc={c.desc}
          disabled={disabled}
          open={open === c.code}
          onOpen={(o) => setOpen(o ? c.code : null)}
        >
          {c.body(value, set)}
        </SettingCard>
      ))}
    </div>
  );
}
