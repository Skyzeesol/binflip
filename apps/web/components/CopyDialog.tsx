"use client";

import { useEffect, useState } from "react";
import { api, patch, post } from "@/lib/api";
import { AutomationCards, MODE_TR_TR, Rec, SELL_STYLE_TR, SettingCard, type AutoConfig } from "@/components/AutomationCards";
import type { CopySettings, Leader, Strategy } from "@/lib/types";

/** LP Agent's defaults for a new copy, plus ours for step 6. */
export const DEFAULT_SETTINGS: CopySettings = {
  sizing: { mode: "percent_of_leader", percent: 100, fixedSol: null, maxPerTxSol: null, maxPerPositionSol: null },
  exit: { withLeader: true, followExitsWhilePaused: false, takeProfitPct: 10, stopLossPct: 10, trailingStopPct: null, slBouncePct: null, hardStopPct: null, oorAboveMinutes: null, currency: "sol" },
  copy: { dlmmStrategies: ["spot", "curve", "bid_ask", "custom"], dammV2: true, dlmmPro: false },
  protection: { memeProtection: true, smartTokenRetention: false, strHoldSeconds: 60, strSellOnDropPct: 5, strSellOnLeaderSell: true, minTokenAgeHours: null, minMarketCapUsd: null },
  management: { mode: "staged_flip", flipThresholdPct: 10, reshapeBins: 12, compoundMinutes: null, convertFeesToSol: false },
};

const STRATS: Array<{ id: Strategy; code: string; label: string; hint: string }> = [
  { id: "spot", code: "SP", label: "Spot", hint: "Likidite aralığa eşit dağıtılmış pozisyonlar." },
  { id: "curve", code: "CV", label: "Curve", hint: "Likiditesi fiyatın yakınında yoğun pozisyonlar." },
  { id: "bid_ask", code: "BA", label: "Bid-Ask", hint: "Likiditesi aralığın kenarlarında yoğun pozisyonlar." },
  { id: "custom", code: "OZ", label: "Özel", hint: "Bu üçüne uymayan diğer şekiller." },
];

const num = (v: string) => (v.trim() === "" ? null : Number(v));
const str = (v: number | null | undefined) => (v === null || v === undefined ? "" : String(v));

export function CopyDialog({ leader, onClose, onSaved, initialAddress = "" }: { leader: Leader | null; onClose: () => void; onSaved: () => void; initialAddress?: string }) {
  const isNew = !leader;
  const [step, setStep] = useState(0);
  const [address, setAddress] = useState(initialAddress);
  const [label, setLabel] = useState(leader?.label ?? "");
  const [s, setS] = useState<CopySettings>(leader?.settings ?? DEFAULT_SETTINGS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof CopySettings>(k: K, v: Partial<CopySettings[K]>) => setS((p) => ({ ...p, [k]: { ...p[k], ...v } }));
  const [open, setOpen] = useState<string | null>("KB");
  const go = (i: number) => {
    setStep(i);
    setOpen(i === 0 ? "KB" : null);
  };

  // Exit rules and management use the same cards as Settings (AR is not offered: copies follow the leader's moves).
  const auto: AutoConfig = {
    mode: s.management.mode,
    flipThresholdPct: s.management.flipThresholdPct,
    sellStyle: s.management.sellStyle ?? "above_price",
    reshapeBins: s.management.reshapeBins ?? 12,
    compoundMinutes: s.management.compoundMinutes,
    accumulateFees: s.management.convertFeesToSol,
    arMode: "off",
    arBufferBins: 0,
    arCooldownMinutes: 0,
    arShape: "bid_ask",
    takeProfitPct: s.exit.takeProfitPct,
    stopLossPct: s.exit.stopLossPct,
    trailingStopPct: s.exit.trailingStopPct,
    slBouncePct: s.exit.slBouncePct ?? null,
    hardStopPct: s.exit.hardStopPct ?? null,
    oorAboveMinutes: s.exit.oorAboveMinutes ?? null,
  };
  const setAuto = (v: AutoConfig) =>
    setS((p) => ({
      ...p,
      exit: { ...p.exit, takeProfitPct: v.takeProfitPct, stopLossPct: v.stopLossPct, trailingStopPct: v.trailingStopPct, slBouncePct: v.slBouncePct, hardStopPct: v.hardStopPct, oorAboveMinutes: v.oorAboveMinutes },
      management: { ...p.management, mode: v.mode, flipThresholdPct: v.flipThresholdPct, sellStyle: v.sellStyle, reshapeBins: v.reshapeBins, compoundMinutes: v.compoundMinutes, convertFeesToSol: v.accumulateFees },
    }));

  // LP Agent dialog: suggested % (our net worth ÷ leader's) and the High-frequency warning.
  const [ins, setIns] = useState<Insights | null>(null);
  const target = (leader?.address ?? address).trim();
  useEffect(() => {
    setIns(null);
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(target)) return;
    const t = setTimeout(() => void api<Insights>(`/v1/insights?address=${target}`).then(setIns).catch(() => undefined), 400);
    return () => clearTimeout(t);
  }, [target]);

  const sizeMain = s.sizing.mode === "fixed_sol" ? `${s.sizing.fixedSol ?? "?"} SOL` : `%${s.sizing.percent ?? "—"}`;
  const sizeSum =
    s.sizing.mode === "fixed_sol"
      ? `${s.sizing.fixedSol ?? "?"} SOL sabit${s.sizing.maxPerTxSol ? `, işlem başı en fazla ${s.sizing.maxPerTxSol} SOL` : ""}`
      : `%${s.sizing.percent ?? "—"}${s.sizing.maxPerTxSol ? `, işlem başı en fazla ${s.sizing.maxPerTxSol} SOL` : ", üst sınır yok"}`;
  const exitSum = [s.exit.takeProfitPct ? `TP %${s.exit.takeProfitPct}` : null, s.exit.stopLossPct ? `SL %${s.exit.stopLossPct}` : null, s.exit.trailingStopPct ? `iz süren %${s.exit.trailingStopPct}` : null, s.exit.slBouncePct ? `dipten +${s.exit.slBouncePct} puan` : null, s.exit.hardStopPct ? `kesin zarar durdur %${s.exit.hardStopPct}` : null, s.exit.oorAboveMinutes ? `aralık üstü ${s.exit.oorAboveMinutes} dk` : null]
    .filter(Boolean)
    .join(" · ") || "Sadece liderle çık";
  const copySum = `DLMM: ${s.copy.dlmmStrategies.length === 4 ? "hepsi" : s.copy.dlmmStrategies.join(", ") || "hiçbiri"}${s.copy.dammV2 ? " · DAMM V2" : ""}${s.copy.dlmmPro ? " · DLMM Pro" : ""}`;
  const protSum = [s.protection.memeProtection ? "Meme koruması" : null, s.protection.smartTokenRetention ? `Token tutma ${s.protection.strHoldSeconds} sn` : null].filter(Boolean).join(" · ") || "Kapalı";
  const mgmtSum = `${MODE_TR_TR[s.management.mode]}${s.management.mode === "staged_flip" ? ` %${s.management.flipThresholdPct}` : s.management.mode === "precision_hybrid" ? ` ${s.management.reshapeBins ?? 12} bin` : ""}${s.management.sellStyle && s.management.sellStyle !== "above_price" ? ` · ${SELL_STYLE_TR[s.management.sellStyle]}` : ""}${s.management.compoundMinutes ? ` · ${s.management.convertFeesToSol ? "fee biriktir" : "compound"}` : ""}`;

  const steps = [
    { title: "Boyut", sum: sizeSum, desc: "Liderin her pozisyonunun ne kadarını kopyalayacağın." },
    { title: "Çıkış kuralları", sum: exitSum, desc: "Kopya, lider kapatmadan önce kendi kendine ne zaman kapanır. Hangisi önce gelirse." },
    { title: "Ne kopyalanacak", sum: copySum, desc: "Kapalı olan tipteki lider pozisyonları atlanır." },
    { title: "Koruma", sum: protSum, desc: "Bu liderin işlemlerinde botun davranışını değiştiren korumalar." },
    { title: "Etiket", sum: isNew ? label || "—" : label, desc: "Listelerde ve kayıtlarda bu cüzdanın adı." },
    { title: "Yönetim", sum: mgmtSum, desc: "Bizim farkımız: kopyalanan pozisyonu kendi kurallarımızla yönetmek. Otomatik aralık taşıma kopyalarda yok; lider taşıyınca kopya da taşınır.", ours: true },
  ];

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      if (s.sizing.mode === "percent_of_leader" && s.sizing.percent === null && s.sizing.maxPerTxSol === null) throw new Error("Kopya yüzdesi, işlem başı üst sınır ya da ikisi birden gerekli.");
      if (isNew) await post("/v1/leaders", { address: address.trim(), label: label.trim(), settings: s });
      else await patch(`/v1/leaders/${leader.id}`, { ...s, label: label.trim() || undefined });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <h2>{isNew ? "Yeni cüzdan kopyala" : `${leader.label} — kopya ayarları`}</h2>
          <div className="spacer" />
          <button className="btn btn-sm btn-ghost" onClick={onClose} aria-label="Kapat">✕</button>
        </div>

        <div className="dialog-body">
          <div className="steps">
            {steps.map((st, i) => (
              <button key={st.title} className={`step ${i === step ? "active" : ""} ${st.ours ? "ours" : ""}`} onClick={() => go(i)}>
                <span className="step-title"><span className="step-num">{i + 1}</span>{st.title}</span>
                <span className="step-sum">{st.sum}</span>
              </button>
            ))}
            <div className="note" style={{ margin: 10 }}>Kopyalamak için en az <b>5 SOL</b> net varlık önerilir: her kopya swap ve ağ ücreti öder.</div>
          </div>

          <div className="step-panel">
            <div className="step-head"><h3>{steps[step].title}</h3><p className="muted">{steps[step].desc}</p></div>

            {step === 0 && (
              <div className="ac-list">
                {ins?.highFrequency && (
                  <div className="banner banner-warn" style={{ margin: 0, display: "block" }}>
                    <b>Yüksek frekans:</b> bu cüzdan pozisyonlarını ortalama {ins.avgHoldMinutes?.toFixed(0)} dakika tutuyor. Her kopyada giriş swap'ı, çıkış swap'ı ve ağ ücreti ödersin.
                    {ins.reAdd1mPct !== null && ins.reAdd1mPct >= 20 && (
                      <> Çıkışlarının %{ins.reAdd1mPct.toFixed(0)}'inde aynı token'ı 1 dakika içinde geri ekliyor. <button className="btn btn-sm" onClick={() => set("protection", { smartTokenRetention: true })}>Akıllı token tutmayı aç</button></>
                    )}
                  </div>
                )}
                <SettingCard code="KB" name="Kopya boyutu" on summary={sizeMain} desc="Liderin her pozisyonunun ne kadarını kopyalayacağın: liderin yüzdesi ya da her pozisyonda sabit SOL." open={open === "KB"} onOpen={(o) => setOpen(o ? "KB" : null)}>
                  <label className="field">
                    Yöntem
                    <select value={s.sizing.mode} onChange={(e) => set("sizing", { mode: e.target.value as CopySettings["sizing"]["mode"] })}>
                      <option value="percent_of_leader">Liderin yüzdesi</option>
                      <option value="fixed_sol">Sabit SOL</option>
                    </select>
                  </label>
                  {s.sizing.mode === "percent_of_leader" ? (
                    <label className="field">
                      Kopya yüzdesi (%)
                      <input type="number" min={1} max={10000} value={str(s.sizing.percent)} onChange={(e) => set("sizing", { percent: num(e.target.value) })} />
                      <span className="hint">
                        1–10000.{" "}
                        {ins?.suggestedPct != null ? (
                          <>Önerilen: <b>%{ins.suggestedPct.toFixed(2)}</b> (senin {ins.ourNetWorthSol?.toFixed(2)} SOL ÷ liderin {ins.leaderNetWorthSol?.toFixed(2)} SOL). <button type="button" className="btn btn-sm" onClick={() => set("sizing", { percent: Math.max(1, Math.round(ins.suggestedPct! * 100) / 100) })}>Uygula</button></>
                        ) : (
                          "Önerilen: senin net varlığın ÷ liderin net varlığı."
                        )}
                        {ins?.suggestedPct != null && ins.suggestedPct <= 1 ? " Lider senden çok büyük: işlem başı üst sınır koyman önerilir." : ""}
                      </span>
                      <Rec v={ins?.suggestedPct != null ? `%${ins.suggestedPct.toFixed(2)}` : "net varlık oranı"}>Lider cüzdanının büyüklüğüne göre aynı riski alırsın; liderin %100'ü küçük cüzdanı tek pozisyonda boşaltabilir.</Rec>
                    </label>
                  ) : (
                    <label className="field">
                      Pozisyon başına SOL
                      <input type="number" min={0} step="0.01" placeholder="önerilen 0,2" value={str(s.sizing.fixedSol)} onChange={(e) => set("sizing", { fixedSol: num(e.target.value) })} />
                      <Rec v="0,2–0,5 SOL">Her kopya swap ve ağ ücreti öder; çok küçük tutarda bu masraf fee kazancını geçer.</Rec>
                    </label>
                  )}
                </SettingCard>
                <SettingCard code="TX" name="İşlem başı üst sınır" on={s.sizing.maxPerTxSol !== null} onToggle={(on) => set("sizing", { maxPerTxSol: on ? 1 : null })} summary={`${s.sizing.maxPerTxSol} SOL`} desc="Her açma ve eklemede en fazla bu kadar SOL. Açılış kısılırsa sonraki eklemeler aynı küçük oranla yapılır (30 gün)." open={open === "TX"} onOpen={(o) => setOpen(o ? "TX" : null)}>
                  <label className="field">
                    En fazla (SOL)
                    <input type="number" min={0.01} step="0.01" value={str(s.sizing.maxPerTxSol)} onChange={(e) => set("sizing", { maxPerTxSol: Number(e.target.value) > 0 ? Number(e.target.value) : null })} />
                    <Rec v="bakiyenin ~%20'si">Liderin büyük bir açılışı cüzdanı tek pozisyonda boşaltmaz.</Rec>
                  </label>
                </SettingCard>
                <SettingCard code="PS" name="Pozisyon başı üst sınır" on={s.sizing.maxPerPositionSol !== null} onToggle={(on) => set("sizing", { maxPerPositionSol: on ? 1 : null })} summary={`${s.sizing.maxPerPositionSol} SOL`} desc="Bir kopyaya toplamda yatırılabilecek en fazla SOL." open={open === "PS"} onOpen={(o) => setOpen(o ? "PS" : null)}>
                  <label className="field">
                    En fazla (SOL)
                    <input type="number" min={0.01} step="0.01" value={str(s.sizing.maxPerPositionSol)} onChange={(e) => set("sizing", { maxPerPositionSol: Number(e.target.value) > 0 ? Number(e.target.value) : null })} />
                    <Rec v="işlem başı sınırın ~2 katı">Lider sonradan ekleme yapsa da tek pozisyondaki risk sınırlı kalır.</Rec>
                  </label>
                </SettingCard>
              </div>
            )}

            {step === 1 && (
              <div className="ac-list">
                <SettingCard code="LC" name="Liderle çık" on={s.exit.withLeader} onToggle={(on) => set("exit", { withLeader: on })} desc="Lider pozisyonunu kapatınca kopya da kapanır." open={false} onOpen={() => undefined} />
                <SettingCard code="DP" name="Duraklatılmışken de çıkışları takip et" on={s.exit.followExitsWhilePaused} onToggle={(on) => set("exit", { followExitsWhilePaused: on })} desc="Kapalıyken (LP Agent gibi) duraklatılan cüzdandan kapanışlar dahil hiçbir şey kopyalanmaz; açık kopyalar kendi kurallarıyla kalır." open={false} onOpen={() => undefined} />
                <AutomationCards value={auto} onChange={setAuto} groups={["exits"]} />
                <p className="hint">Bu kurallar açılışta kopyaya yazılır; sonradan değiştirmek açık kopyaları etkilemez.</p>
              </div>
            )}

            {step === 2 && (
              <div className="ac-list">
                {STRATS.map((x) => (
                  <SettingCard key={x.id} code={x.code} name={`DLMM ${x.label}`} on={s.copy.dlmmStrategies.includes(x.id)} onToggle={(on) => set("copy", { dlmmStrategies: on ? [...s.copy.dlmmStrategies, x.id] : s.copy.dlmmStrategies.filter((y) => y !== x.id) })} summary="Kopyalanır" desc={x.hint} open={false} onOpen={() => undefined} />
                ))}
                <SettingCard code="D2" name="DAMM V2" on={s.copy.dammV2} onToggle={(on) => set("copy", { dammV2: on })} summary="Kopyalanır" desc="Liderin DAMM V2 pozisyonları da kopyalanır." open={false} onOpen={() => undefined} />
                <SettingCard code="DP" name="DLMM Pro (beta)" on={!!s.copy.dlmmPro} onToggle={(on) => set("copy", { dlmmPro: on })} summary={s.copy.dlmmPro ? "Kopyalanır" : "Kapalı"} desc="Liderin DLMM Pro pozisyonları da kopyalanır: aynı tick aralıkları, aynı oranda ekleme ve çekme, kapanışta hepsi çekilip kapatılır. Yeni program, varsayılan kapalı. Canlı işlem sunucuda ayrıca açılmadıkça sadece kayda yazılır." open={false} onOpen={() => undefined} />
              </div>
            )}

            {step === 3 && (
              <div className="ac-list">
                <SettingCard code="MK" name="Meme koruması" on={s.protection.memeProtection} onToggle={(on) => set("protection", { memeProtection: on })} desc="Yatırımın %95'ten fazlası SOL/USDC/USDT dışı token'daysa açma ya da ekleme atlanır." open={false} onOpen={() => undefined} />
                <SettingCard
                  code="TT"
                  name="Akıllı token tutma"
                  on={s.protection.smartTokenRetention}
                  onToggle={(on) => set("protection", { smartTokenRetention: on })}
                  summary={`${s.protection.strHoldSeconds < 60 ? `${s.protection.strHoldSeconds} sn` : `${s.protection.strHoldSeconds / 60} dk`} · %${s.protection.strSellOnDropPct}`}
                  desc={<>Lider çekip kısa sürede aynı token'ı geri eklerse, kopya token'ı satmak yerine bir süre tutar ve geri eklemede kullanır (bir satış + bir alım tasarrufu). Tutulan token'ın fiyatı düşebilir; sadece sık geri ekleme yapan liderlerde aç.{ins?.exitSample ? ` Bu cüzdan çıkışlarının %${ins.reAdd1mPct?.toFixed(0)}'inde 1 dk, %${ins.reAdd5mPct?.toFixed(0)}'inde 5 dk içinde geri ekliyor (${ins.exitSample} çıkış).` : ""}</>}
                  open={open === "TT"}
                  onOpen={(o) => setOpen(o ? "TT" : null)}
                >
                  <label className="field">
                    Tutma süresi
                    <select value={s.protection.strHoldSeconds} onChange={(e) => set("protection", { strHoldSeconds: Number(e.target.value) })}>{[30, 60, 120, 300].map((v) => <option key={v} value={v}>{v < 60 ? `${v} sn` : `${v / 60} dk`}</option>)}</select>
                    <Rec v="1 dk">LP Agent varsayılanı; geri eklemelerin çoğu ilk dakikada oluyor.</Rec>
                  </label>
                  <label className="field">
                    Fiyat düşerse hemen sat (%)
                    <input type="number" min={0.5} max={50} step="0.5" value={s.protection.strSellOnDropPct} onChange={(e) => set("protection", { strSellOnDropPct: Number(e.target.value) })} />
                    <Rec v="%5">LP Agent varsayılanı; tutulan token'ın zararı küçük kalır.</Rec>
                  </label>
                </SettingCard>
              </div>
            )}

            {step === 4 && (
              <div className="stack">
                {isNew && (
                  <label className="field">
                    Lider cüzdan adresi
                    <input type="text" className="mono" placeholder="ör. zbmg9d5x…" value={address} onChange={(e) => setAddress(e.target.value)} />
                    <span className="hint">Sadece kopyalamaya başladıktan sonra açılan pozisyonlar kopyalanır.</span>
                  </label>
                )}
                <label className="field">
                  Etiket
                  <input type="text" maxLength={60} placeholder="ör. Disiplinli Karınca" value={label} onChange={(e) => setLabel(e.target.value)} />
                </label>
              </div>
            )}

            {step === 5 && <AutomationCards value={auto} onChange={setAuto} groups={["management"]} exclude={["AR"]} />}
          </div>
        </div>

        <div className="dialog-foot">
          {error && <span className="neg small">{error}</span>}
          <div className="spacer" />
          {step > 0 && <button className="btn" onClick={() => go(step - 1)}>Geri</button>}
          {step < steps.length - 1 && <button className="btn" onClick={() => go(step + 1)}>İleri</button>}
          <button className="btn btn-primary" onClick={save} disabled={saving || (isNew && (!address.trim() || !label.trim()))}>
            {saving ? "Kaydediliyor…" : isNew ? "Kopyala" : "Kaydet"}
          </button>
        </div>
      </div>
    </div>
  );
}

interface Insights {
  leaderNetWorthSol: number | null;
  ourNetWorthSol: number | null;
  suggestedPct: number | null;
  avgHoldMinutes: number | null;
  closedSample: number;
  reAdd1mPct: number | null;
  reAdd5mPct: number | null;
  exitSample: number;
  highFrequency: boolean;
}
