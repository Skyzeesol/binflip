"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, post } from "@/lib/api";
import type { Me, Risk } from "@/lib/types";
import { AccountPanel } from "@/components/AccountPanel";
import { useCurrency } from "@/lib/currency";

type NavItem = { href: string; label: string; icon: IconName; tab?: string };
const NAV: Array<{ group: string | null; items: NavItem[] }> = [
  {
    group: null,
    items: [
      { href: "/", label: "Overview", icon: "home", tab: "Home" },
      { href: "/portfolio", label: "Portfolio", icon: "wallet", tab: "Portfolio" },
      { href: "/copy", label: "Copy LP", icon: "copy", tab: "Copy" },
    ],
  },
  {
    group: "Market",
    items: [
      { href: "/discover", label: "Discover", icon: "compass", tab: "Discover" },
      { href: "/pools", label: "Pools", icon: "pools" },
      { href: "/smart-lp", label: "Smart LP", icon: "spark" },
    ],
  },
  { group: null, items: [{ href: "/settings", label: "Settings", icon: "gear" }] },
];
const ALL = NAV.flatMap((g) => g.items);
// Mobile bottom bar: the four daily pages + "More" (the rest).
const TABS = ALL.filter((n) => n.tab);
const MORE = ALL.filter((n) => !n.tab);

const isActive = (path: string, href: string) => (href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`));

export function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const [me, setMe] = useState<Me | null>(null);
  const [risk, setRisk] = useState<Risk | null>(null);
  const [more, setMore] = useState(false);
  const { cur, setCur } = useCurrency();

  const load = useCallback(async () => {
    const [m, r] = await Promise.all([api<Me>("/v1/me"), api<Risk>("/v1/risk")]);
    setMe(m);
    setRisk(r);
  }, []);
  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);
  useEffect(() => setMore(false), [path]);

  const toggleKill = async () => {
    if (!risk) return;
    if (!risk.killSwitch && !confirm("Acil durdurma: yeni açma, ekleme, flip ve compound durur. Çıkışlar liderleri takip etmeye devam eder. Emin misiniz?")) return;
    await post(risk.killSwitch ? "/v1/unkill" : "/v1/kill", { reason: "panel" });
    await load();
  };

  const logout = async () => {
    await post("/v1/auth/logout");
    window.location.href = "/login";
  };

  const live = me?.mode === "live";
  return (
    <div className="app">
      <aside className="side" lang="en">
        <Link href="/" className="brand">
          <span className="brand-dot" /> Binflip
        </Link>
        <nav className="side-nav">
          {NAV.map((g, i) => (
            <div key={i} className="side-group">
              {g.group && <div className="side-label">{g.group}</div>}
              {g.items.map((n) => (
                <Link key={n.href} href={n.href} className={isActive(path, n.href) ? "active" : ""}>
                  <Icon name={n.icon} /> {n.label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="side-foot">
          {me && (
            <div className={`mode-card ${live ? "live" : "dry"}`} title={live ? "Gerçek işlemler imzalanıyor" : "Hiçbir işlem imzalanmıyor"}>
              <span className="dot" /> {live ? "LIVE" : "DRY RUN"}
              <span className="muted small">{live ? "Bot cüzdanı imzalıyor" : "Sadece kayıt"}</span>
            </div>
          )}
          {risk && (
            <button className={`btn btn-danger kill ${risk.killSwitch ? "on" : ""}`} onClick={toggleKill}>
              {risk.killSwitch ? "Stopped · Resume" : "Emergency stop"}
            </button>
          )}
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <Link href="/" className="brand brand-m">
            <span className="brand-dot" /> Binflip
          </Link>
          <SearchBox />
          <div className="spacer" />
          {me && (
            <span className={`badge badge-m ${live ? "badge-live" : "badge-dry"}`}>
              <span className="dot" /> {live ? "LIVE" : "DRY"}
            </span>
          )}
          {risk?.killSwitch && <span className="badge badge-neg">Stopped</span>}
          <div className="seg cur-toggle" title="Tutarları SOL ya da USD göster">
            <button className={cur === "sol" ? "on" : ""} onClick={() => setCur("sol")} aria-label="SOL">◎</button>
            <button className={cur === "usd" ? "on" : ""} onClick={() => setCur("usd")} aria-label="USD">$</button>
          </div>
          {me && <AccountPanel me={me} onLogout={logout} />}
        </header>
        {(risk?.fundProtectionTrippedAt || risk?.killSwitch) && (
          <div className="alerts">
            {risk?.fundProtectionTrippedAt && (
              <div className="banner banner-neg">
                Durduruldu: zarar limiti doldu. Yeni açma, ekleme, compound ve flip yapılmıyor; çıkışlar liderleri takip ediyor.
                <div className="spacer" />
                <Link className="btn btn-sm" href="/settings#limits">Limits / Resume</Link>
              </div>
            )}
            {risk?.killSwitch && (
              <div className="banner banner-neg">
                Acil durdurma açık: yeni girişler yapılmıyor, çıkışlar liderleri takip ediyor.
                <div className="spacer" />
                <button className="btn btn-sm" onClick={toggleKill}>Resume</button>
              </div>
            )}
          </div>
        )}
        {children}
      </div>

      <nav className="tabbar" lang="en">
        {TABS.map((n) => (
          <Link key={n.href} href={n.href} className={isActive(path, n.href) ? "active" : ""}>
            <Icon name={n.icon} />
            <span>{n.tab}</span>
          </Link>
        ))}
        <button className={more || MORE.some((n) => isActive(path, n.href)) ? "active" : ""} onClick={() => setMore((v) => !v)}>
          <Icon name="more" />
          <span>More</span>
        </button>
      </nav>
      {more && (
        <div className="sheet-overlay" onClick={() => setMore(false)}>
          <div className="sheet" lang="en" onClick={(e) => e.stopPropagation()}>
            {MORE.map((n) => (
              <Link key={n.href} href={n.href} className={isActive(path, n.href) ? "active" : ""}>
                <Icon name={n.icon} /> {n.label}
              </Link>
            ))}
            {risk && (
              <button className={`btn btn-danger kill ${risk.killSwitch ? "on" : ""}`} onClick={toggleKill}>
                {risk.killSwitch ? "Stopped · Resume" : "Emergency stop"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

type IconName = "home" | "wallet" | "copy" | "compass" | "pools" | "spark" | "gear" | "more";
const PATHS: Record<IconName, string> = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  wallet: "M3 7a2 2 0 0 1 2-2h13v4M3 7v11a2 2 0 0 0 2 2h15V9H5a2 2 0 0 1-2-2zm13 7h.01",
  copy: "M9 9h10v10H9zM5 15V5h10",
  compass: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zm3.5-12.5-2 5-5 2 2-5z",
  pools: "M3 17c2 0 2-1.5 4.5-1.5S10 17 12 17s2-1.5 4.5-1.5S19 17 21 17M3 12c2 0 2-1.5 4.5-1.5S10 12 12 12s2-1.5 4.5-1.5S19 12 21 12M3 7c2 0 2-1.5 4.5-1.5S10 7 12 7s2-1.5 4.5-1.5S19 7 21 7",
  spark: "M12 3v4m0 10v4M3 12h4m10 0h4M6.3 6.3l2.8 2.8m5.8 5.8 2.8 2.8m0-11.4-2.8 2.8m-5.8 5.8-2.8 2.8",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-2-1.2L14.5 3h-5l-.4 2.6a7 7 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 2 1.2l.4 2.6h5l.4-2.6a7 7 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2z",
  more: "M5 12h.01M12 12h.01M19 12h.01",
};
export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg className="ico" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === "more" ? 3 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name]} />
    </svg>
  );
}

/** LP Agent "Search anything" (shortcut /): paste a pool, token or wallet address. */
function SearchBox() {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "/" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault();
        document.getElementById("global-search")?.focus();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);
  const go = async (e: React.FormEvent) => {
    e.preventDefault();
    const v = q.trim();
    if (!v) return;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v)) {
      window.location.href = `/pools?q=${encodeURIComponent(v)}`;
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ href: string }>(`/v1/resolve/${v}`);
      window.location.href = r.href;
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={go} className="search hide-sm" role="search">
      <input id="global-search" type="text" placeholder={busy ? "Aranıyor…" : "Havuz, token ya da cüzdan ara  /"} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Ara" />
    </form>
  );
}
