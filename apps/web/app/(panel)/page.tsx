"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { ago, reasonTr, short } from "@/lib/format";
import { Amount, Pct, tone } from "@/components/Num";
import { TokenIcon } from "@/components/market";
import { Skeleton } from "@/components/ui";
import type { Account, Leader, PfPosition, Portfolio, Risk } from "@/lib/types";

interface Attention {
  id: string;
  level: "neg" | "warn";
  kind: string;
  title: string;
  detail: string | null;
  at: string | null;
  href: string | null;
  reason?: string | null;
}
interface Activity {
  id: string;
  at: string;
  kind: string;
  status: string;
  reason: string | null;
  solDelta: number | null;
  signature: string | null;
  token: string | null;
  pool: string | null;
  positionId: string | null;
  source: string | null;
}
interface Overview {
  mode: "live" | "dry_run";
  activeLeaders: number;
  spentTodaySol: number;
  maxSolPerDay: number | null;
  reserveSol: number;
  attention: Attention[];
  activity: Activity[];
}

const KIND: Record<string, string> = {
  open: "Open",
  add: "Add",
  remove: "Withdraw",
  flip: "Flip",
  reshape: "Reshape",
  claim: "Claim",
  compound: "Compound",
  close: "Close",
  swap: "Swap",
  rebalance: "Rebalance",
  withdraw: "Transfer",
};

/** Owner's home: is the bot healthy, what needs me, how is it doing, what just happened. */
export default function OverviewPage() {
  const [ov, setOv] = useState<Overview | null>(null);
  const [acct, setAcct] = useState<Account | null>(null);
  const [pf, setPf] = useState<Portfolio | null>(null);
  const [open, setOpen] = useState<PfPosition[] | null>(null);
  const [leaders, setLeaders] = useState<Leader[] | null>(null);
  const [risk, setRisk] = useState<Risk | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    // Each block fills in when its data arrives: a slow wallet read doesn't hold the page.
    const run = <T,>(p: Promise<T>, set: (v: T) => void) => p.then(set).catch((e: Error) => setErr(e.message));
    await Promise.all([
      run(api<Overview>("/v1/overview"), setOv),
      run(api<Account>("/v1/account"), setAcct),
      run(api<Portfolio>("/v1/portfolio?range=7D&group=day"), setPf),
      run(api<{ positions: PfPosition[] }>("/v1/portfolio/positions?status=open&limit=50"), (r) => setOpen(r.positions)),
      run(api<Leader[]>("/v1/leaders"), setLeaders),
      run(api<Risk>("/v1/risk"), setRisk),
    ]);
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  const attention = [...(ov?.attention ?? []), ...clientAttention(ov, acct, open, leaders)];
  const days = last7(pf);
  const pnl7 = days.reduce((s, d) => s + (d.value ?? 0), 0);
  const today = days[days.length - 1]?.value ?? 0;
  const fees7 = (pf?.history.fee ?? []).reduce((s, b) => s + (b.value ?? 0), 0);
  const inRange = open?.filter((p) => p.range?.inRange).length ?? 0;
  const activeLeaders = leaders?.filter((l) => l.status === "active") ?? [];

  return (
    <main className="page page-wide ov">
      <div className="page-head">
        <div>
          <h1 lang="en">Overview</h1>
          <div className="sub">Botun durumu, dikkat isteyenler ve son hareketler. 30 sn&apos;de bir yenilenir.</div>
        </div>
        <div className="spacer" />
        <Link className="btn btn-sm" href="/pools" lang="en">
          + New position
        </Link>
        <Link className="btn btn-sm btn-primary" href="/copy" lang="en">
          Copy a wallet
        </Link>
      </div>
      {err && !ov && <div className="banner banner-neg">Veri alınamadı: {err}</div>}

      {/* Status strip */}
      <div className="status-strip" lang="en">
        <Status label="Mode" value={ov ? (ov.mode === "live" ? "LIVE" : "DRY RUN") : null} tone={ov?.mode === "live" ? "neg" : "warn"} />
        <Status label="Bot wallet" value={acct ? (acct.sol === null ? "—" : <Amount sol={acct.sol} d={3} />) : null} hint={acct?.wallet ? short(acct.wallet) : undefined} />
        <Status
          label="Entries"
          value={risk ? (risk.killSwitch ? "Stopped" : risk.fundProtectionTrippedAt ? "Loss limit hit" : "Running") : null}
          tone={risk && (risk.killSwitch || risk.fundProtectionTrippedAt) ? "neg" : "pos"}
        />
        <Status label="Copying" value={leaders ? `${activeLeaders.length} wallet${activeLeaders.length === 1 ? "" : "s"}` : null} hint={leaders ? `${leaders.length - activeLeaders.length} paused` : undefined} />
        <Status
          label="Today spent"
          value={ov ? <>{ov.spentTodaySol.toFixed(2)}{ov.maxSolPerDay ? ` / ${ov.maxSolPerDay.toFixed(2)}` : ""} ◎</> : null}
          meter={ov?.maxSolPerDay ? Math.min(1, ov.spentTodaySol / ov.maxSolPerDay) : undefined}
        />
      </div>

      {/* KPIs */}
      <div className="kpis" lang="en">
        <Kpi label="Net Worth" big value={acct ? acct.netWorth === null ? <span className="muted">Bakiye alınamadı</span> : <Amount sol={acct.netWorth} d={3} /> : null}
          foot={acct ? <>Wallet <Amount sol={acct.sol} d={3} /> · Positions <Amount sol={acct.positionsValue} d={3} /></> : null} />
        <Kpi label="PnL · 7D" value={pf ? <Amount sol={pnl7} d={4} signed className={tone(pnl7)} /> : null} foot={pf ? <>Today <Amount sol={today} d={4} signed className={tone(today)} /></> : null} chart={pf ? days : undefined} />
        <Kpi label="Open positions" value={open ? <>{open.length}</> : null} foot={open ? <>{inRange} in range · <Amount sol={pf?.openValue ?? null} d={3} /></> : null} />
        <Kpi label="Fees · 7D" value={pf ? <Amount sol={fees7} d={4} /> : null} foot={pf ? <>Unclaimed <Amount sol={pf.openUnclaimed} d={4} /></> : null} />
      </div>

      <div className="ov-grid">
        <section className="card">
          <header className="card-head">
            <h2>
              Needs attention <span lang="tr" className="count">{ov ? attention.length : "…"}</span>
            </h2>
          </header>
          {!ov ? (
            <Skeleton rows={3} />
          ) : attention.length === 0 ? (
            <div className="ok-state">
              <span className="ok-dot" /> Her şey yolunda. Bekleyen bir sorun yok.
            </div>
          ) : (
            <ul className="attn">
              {attention.map((a) => {
                const body = (
                  <>
                    <span className={`attn-dot ${a.level}`} />
                    <div className="attn-text">
                      <b>{a.title}</b>
                      {(a.detail || a.reason) && <span className="muted small">{a.detail ?? `En sık neden: ${reasonTr(a.reason ?? null)}`}</span>}
                    </div>
                    {a.at && <span className="muted small nowrap">{ago(a.at)}</span>}
                    {a.href && <span className="chev">›</span>}
                  </>
                );
                return <li key={a.id}>{a.href ? <Link href={a.href}>{body}</Link> : <div>{body}</div>}</li>;
              })}
            </ul>
          )}
        </section>

        <section className="card">
          <header className="card-head">
            <h2 lang="en">Recent activity</h2>
            <Link className="link small" href="/copy">
              Copy Logs ›
            </Link>
          </header>
          {!ov ? (
            <Skeleton rows={5} />
          ) : ov.activity.length === 0 ? (
            <div className="empty">Henüz işlem yok.</div>
          ) : (
            <ul className="feed">
              {ov.activity.map((a) => (
                <li key={a.id}>
                  <span className={`kind-chip k-${a.kind} ${a.status === "failed" ? "failed" : ""}`} lang="en">
                    {KIND[a.kind] ?? a.kind}
                  </span>
                  <div className="feed-text">
                    <b>{a.token ?? "—"}</b>
                    <span className="muted small">
                      {a.status === "failed" ? <span className="neg">Failed · {reasonTr(a.reason)}</span> : a.reason ? reasonTr(a.reason) : a.source === "manual" ? "Manuel" : a.source ? `Kopya · ${a.source}` : ""}
                    </span>
                  </div>
                  <div className="feed-right">
                    {a.solDelta !== null && a.solDelta !== 0 && <Amount sol={a.solDelta} d={4} signed className={tone(a.solDelta)} />}
                    <span className="muted small">
                      {a.signature ? (
                        <a href={`https://solscan.io/tx/${a.signature}`} target="_blank" rel="noreferrer">
                          {ago(a.at)} ↗
                        </a>
                      ) : (
                        ago(a.at)
                      )}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="card">
        <header className="card-head">
          <h2 lang="en">
            Open positions <span className="count">{open?.length ?? "…"}</span>
          </h2>
          <Link className="link small" href="/portfolio" lang="en">
            Portfolio ›
          </Link>
        </header>
        {!open ? (
          <Skeleton rows={3} />
        ) : open.length === 0 ? (
          <div className="empty">
            Açık pozisyon yok. <Link className="link" href="/pools">Havuzlardan</Link> açabilir ya da bir cüzdanı <Link className="link" href="/copy">kopyalayabilirsiniz</Link>.
          </div>
        ) : (
          <div className="pos-list" lang="en">
            {open.slice(0, 8).map((p) => (
              <Link key={p.id} href={`/pools/${p.pool}?protocol=${p.protocol}`} className="pos-row">
                <TokenIcon icon={p.token?.icon} symbol={p.token?.symbol} size={30} />
                <div className="pos-name">
                  <b>{p.token?.symbol ?? short(p.pool)}</b>
                  <span className="muted small">
                    {p.source === "auto" ? p.leaderLabel ?? "Copy" : "Manual"} · {p.protocol === "dlmm" ? "DLMM" : "DAMM V2"}
                  </span>
                </div>
                <RangePill p={p} />
                <div className="pos-num">
                  <Amount sol={p.value} d={3} />
                  <span className="small">
                    <Pct v={p.pnlPct} className={tone(p.pnlPct)} />
                  </span>
                </div>
              </Link>
            ))}
            {open.length > 8 && (
              <Link className="pos-more" href="/portfolio">
                +{open.length - 8} more ›
              </Link>
            )}
          </div>
        )}
      </section>

      <section className="card">
        <header className="card-head">
          <h2 lang="en">Copied wallets</h2>
          <Link className="link small" href="/copy" lang="en">
            Copy LP ›
          </Link>
        </header>
        {!leaders ? (
          <Skeleton rows={2} />
        ) : leaders.length === 0 ? (
          <div className="empty">
            Henüz kopyalanan cüzdan yok. <Link className="link" href="/smart-lp">Smart LP</Link>&apos;den başarılı cüzdanlar bulabilirsiniz.
          </div>
        ) : (
          <div className="table-wrap">
            <table className="ov-table" lang="en">
              <thead>
                <tr>
                  <th>Wallet</th>
                  <th>Status</th>
                  <th className="num">PnL</th>
                  <th className="num hide-sm">Closed 7D</th>
                  <th className="num hide-sm">Avg hold</th>
                  <th className="num">Last move</th>
                </tr>
              </thead>
              <tbody>
                {leaders.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <Link href={`/wallet/${l.address}`} className="pair-name">
                        {l.label}
                      </Link>{" "}
                      {l.highFrequency && <span className="badge badge-warn" title="Ortalama tutma süresi 18 dakikanın altında: sık aç/kapa, ağ ücreti ve kayma maliyeti yüksek">High-frequency</span>}
                      <div className="muted small mono">{short(l.address)}</div>
                    </td>
                    <td>
                      <span className={`badge ${l.status === "active" ? "badge-pos" : ""}`}>
                        <span className="dot" /> {l.status === "active" ? "Active" : "Paused"}
                      </span>
                    </td>
                    <td className="num">
                      <Amount sol={l.pnlSol} d={4} signed className={tone(l.pnlSol)} />
                      {l.pnlMissing > 0 && <span className="muted">*</span>}
                    </td>
                    <td className="num hide-sm">{l.closed7d}</td>
                    <td className="num hide-sm">{l.avgHoldMinutes7d === null ? "—" : l.avgHoldMinutes7d < 60 ? `${Math.round(l.avgHoldMinutes7d)}m` : `${(l.avgHoldMinutes7d / 60).toFixed(1)}h`}</td>
                    <td className="num muted small" lang="tr">{ago(l.lastActivity)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}

/** Attention items the client can see from data it already has. */
function clientAttention(ov: Overview | null, acct: Account | null, open: PfPosition[] | null, leaders: Leader[] | null): Attention[] {
  const out: Attention[] = [];
  if (acct && acct.netWorth === null && acct.wallet) {
    out.push({ id: "acct", level: "warn", kind: "wallet", title: "Bot cüzdanı okunamadı", detail: acct.error ?? null, at: null, href: null });
  }
  if (ov?.mode === "live" && acct?.sol !== null && acct?.sol !== undefined && acct.sol < ov.reserveSol + 0.05) {
    out.push({
      id: "lowbal",
      level: "neg",
      kind: "balance",
      title: "Bot cüzdanında bakiye düşük",
      detail: `${acct.sol.toFixed(3)} SOL; ${ov.reserveSol} SOL rezerv tutulur, yeni açılışlar "Yetersiz bakiye" ile atlanır.`,
      at: null,
      href: null,
    });
  }
  const retrying = ov?.attention.some((a) => a.kind === "tokens_left") ?? false;
  const left = (acct?.tokens ?? []).filter((t) => (t.valueSol ?? 0) >= 0.005);
  if (left.length > 0 && !retrying) {
    const total = left.reduce((s, t) => s + (t.valueSol ?? 0), 0);
    out.push({
      id: "tokens",
      level: "warn",
      kind: "tokens",
      title: `Cüzdanda satılmamış token: ${left.map((t) => t.symbol ?? short(t.mint)).slice(0, 3).join(", ")}${left.length > 3 ? ` +${left.length - 3}` : ""}`,
      detail: `≈ ${total.toFixed(4)} SOL. Hiçbir çıkış bunları satmıyor; hesap menüsünden görebilirsiniz.`,
      at: null,
      href: null,
    });
  }
  const oor = (open ?? []).filter((p) => p.range && !p.range.inRange && p.state === "ACTIVE");
  if (oor.length > 0) {
    out.push({ id: "oor", level: "warn", kind: "range", title: `${oor.length} pozisyon aralık dışında`, detail: "Fee kazanmıyor. Yönetim kuralları (flip, TP/SL) devrede.", at: null, href: "/portfolio" });
  }
  for (const l of leaders ?? []) {
    if (l.status === "active" && l.highFrequency) {
      out.push({
        id: `hf_${l.id}`,
        level: "warn",
        kind: "leader",
        title: `${l.label}: yüksek frekanslı cüzdan`,
        detail: `Son 7 gün ${l.closed7d} kapanış, ortalama ${Math.round(l.avgHoldMinutes7d ?? 0)} dk tutma, ${l.feesPaid7dSol.toFixed(4)} SOL ağ ücreti.`,
        at: null,
        href: "/copy",
      });
    }
  }
  return out;
}

/** The last 7 UTC days, zero where nothing closed. */
function last7(pf: Portfolio | null): Array<{ day: string; value: number | null }> {
  const by = new Map((pf?.history.pnl ?? []).map((b) => [b.bucket.slice(0, 10), b.value]));
  const out: Array<{ day: string; value: number | null }> = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    out.push({ day: d, value: by.has(d) ? (by.get(d) ?? null) : 0 });
  }
  return out;
}

function Status({ label, value, hint, tone: t, meter }: { label: string; value: React.ReactNode; hint?: string; tone?: "pos" | "neg" | "warn"; meter?: number }) {
  return (
    <div className="st">
      <span className="st-label">{label}</span>
      {value === null ? <span className="sk sk-line" style={{ width: 70 }} /> : <span className={`st-value ${t ?? ""}`}>{t && <span className="dot" />} {value}</span>}
      {hint && <span className="muted small mono">{hint}</span>}
      {meter !== undefined && (
        <span className="meter">
          <span style={{ width: `${meter * 100}%` }} className={meter >= 0.9 ? "hot" : ""} />
        </span>
      )}
    </div>
  );
}

function Kpi({ label, value, foot, big, chart }: { label: string; value: React.ReactNode; foot?: React.ReactNode; big?: boolean; chart?: Array<{ day: string; value: number | null }> }) {
  return (
    <div className={`card kpi ${big ? "kpi-hero" : ""}`}>
      <span className="kpi-label">{label}</span>
      {value === null ? <span className="sk sk-big" /> : <span className={big ? "kpi-big" : "kpi-value"}>{value}</span>}
      {foot && <span className="kpi-foot muted small">{foot}</span>}
      {chart && <Bars days={chart} />}
    </div>
  );
}

function Bars({ days }: { days: Array<{ day: string; value: number | null }> }) {
  const max = Math.max(1e-9, ...days.map((d) => Math.abs(d.value ?? 0)));
  return (
    <div className="bars" aria-hidden>
      {days.map((d) => (
        <span key={d.day} title={`${d.day}: ${d.value === null ? "veri eksik" : d.value.toFixed(4)}`}>
          <i className={(d.value ?? 0) >= 0 ? "up" : "down"} style={{ height: `${Math.max(4, (Math.abs(d.value ?? 0) / max) * 100)}%` }} />
        </span>
      ))}
    </div>
  );
}

function RangePill({ p }: { p: PfPosition }) {
  if (!p.range) return <span className="badge hide-sm">—</span>;
  return (
    <span className={`badge hide-sm ${p.range.inRange ? "badge-pos" : "badge-warn"}`} title={`${p.range.lowerPct.toFixed(1)}% … +${p.range.upperPct.toFixed(1)}%`}>
      <span className="dot" /> {p.range.inRange ? "In range" : "Out of range"}
    </span>
  );
}
