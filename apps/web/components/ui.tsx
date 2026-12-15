"use client";

/** Placeholder rows while a block loads (instead of a bare "Yükleniyor…"). */
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="sk-wrap" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="sk-row">
          <span className="sk sk-dot" />
          <span className="sk sk-line" style={{ width: `${55 + ((i * 17) % 35)}%` }} />
        </div>
      ))}
    </div>
  );
}

/** Whole-page loading state: a title bar and a few cards of skeleton rows. */
export function PageSkeleton({ cards = 2 }: { cards?: number }) {
  return (
    <main className="page" aria-busy="true">
      <div className="page-head">
        <span className="sk sk-title" />
      </div>
      <div className="stack">
        {Array.from({ length: cards }, (_, i) => (
          <div key={i} className="card">
            <Skeleton rows={3} />
          </div>
        ))}
      </div>
    </main>
  );
}
