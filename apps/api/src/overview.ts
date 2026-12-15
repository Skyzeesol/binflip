import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { TokenInfoClient, type Config } from "@binflip/core";
import { schema, type Db } from "@binflip/db";

/** Problems that need the owner: shown at the top of the Overview page. */
export type Attention = {
  id: string;
  level: "neg" | "warn";
  kind: "needs_review" | "failed" | "tokens_left" | "daily_limit";
  title: string;
  detail: string | null;
  at: string | null;
  href: string | null;
  /** Machine reason (txs.reason) the panel translates. */
  reason?: string | null;
};

const REVIEW_REASONS = ["partial_needs_review", "interrupted_needs_review"];
const sol = (v: bigint | null | undefined) => (v === null || v === undefined ? null : Number(v) / 1e9);

/**
 * GET /v1/overview: what the home page needs in one call that other endpoints don't give:
 * things needing attention, today's spend vs the daily limit, recent activity (this mode only).
 * Balances, net worth, positions and leaders come from their own endpoints.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerOverview(app: FastifyInstance<any, any, any, any>, db: Db, config: Config) {
  const tokens = new TokenInfoClient();
  const symbolOf = async (mint: string | null) => {
    if (!mint) return null;
    try {
      return (await tokens.get(mint)).symbol ?? null;
    } catch {
      return null;
    }
  };

  app.get("/v1/overview", async (req) => {
    const uid = req.userId!;
    const dry = config.mode !== "live";
    const now = Date.now();
    const mine = and(eq(schema.txs.userId, uid), eq(schema.txs.dryRun, dry));

    const [review, failed, retrying, recent, spentRow, riskRow, activeCount] = await Promise.all([
      db
        .select({ tx: schema.txs, pool: schema.positions.pool, mint: schema.positions.mintX })
        .from(schema.txs)
        .leftJoin(schema.positions, eq(schema.positions.id, schema.txs.positionId))
        .where(and(mine, inArray(schema.txs.reason, REVIEW_REASONS), gte(schema.txs.createdAt, new Date(now - 3 * 86_400_000))))
        .orderBy(desc(schema.txs.createdAt))
        .limit(10),
      db
        .select({ reason: schema.txs.reason, n: sql<number>`count(*)::int`, last: sql<Date>`max(${schema.txs.createdAt})` })
        .from(schema.txs)
        .where(and(mine, eq(schema.txs.status, "failed"), gte(schema.txs.createdAt, new Date(now - 86_400_000)), sql`(${schema.txs.reason} is null or ${schema.txs.reason} not in ('partial_needs_review', 'interrupted_needs_review'))`))
        .groupBy(schema.txs.reason),
      db
        .select({ tx: schema.txs })
        .from(schema.txs)
        .where(and(mine, eq(schema.txs.kind, "swap"), eq(schema.txs.reason, "tokens_left_retrying"), inArray(schema.txs.status, ["planned", "submitted"])))
        .orderBy(desc(schema.txs.createdAt))
        .limit(10),
      db
        .select({ tx: schema.txs, pool: schema.positions.pool, mint: schema.positions.mintX, leader: schema.leaders.label })
        .from(schema.txs)
        .leftJoin(schema.positions, eq(schema.positions.id, schema.txs.positionId))
        .leftJoin(schema.leaders, eq(schema.leaders.id, schema.positions.leaderId))
        .where(and(mine, inArray(schema.txs.status, dry ? ["planned", "confirmed", "failed"] : ["confirmed", "failed", "submitted"]), sql`${schema.txs.reason} is distinct from 'leader_paused'`))
        .orderBy(desc(schema.txs.createdAt))
        .limit(14),
      (() => {
        const start = new Date();
        start.setUTCHours(0, 0, 0, 0);
        return db
          .select({ spent: sql<string>`coalesce(sum(-${schema.txs.solDelta}), 0)` })
          .from(schema.txs)
          .where(
            and(
              mine,
              gte(schema.txs.createdAt, start),
              inArray(schema.txs.kind, ["open", "add"]),
              sql`(${schema.txs.status} in ('planned', 'simulated', 'submitted', 'confirmed') or ${schema.txs.reason} = 'partial_needs_review')`,
            ),
          );
      })(),
      db.select().from(schema.userRiskSettings).where(eq(schema.userRiskSettings.userId, uid)),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.leaders)
        .where(and(eq(schema.leaders.userId, uid), eq(schema.leaders.status, "active"))),
    ]);

    const symbols = new Map<string, string | null>();
    const mints = [...new Set([...review, ...recent].map((r) => r.mint).filter((m): m is string => !!m))].slice(0, 20);
    await Promise.all(mints.map(async (m) => symbols.set(m, await symbolOf(m))));
    const name = (mint: string | null, pool: string | null) => (mint && symbols.get(mint)) || (pool ? `${pool.slice(0, 4)}…${pool.slice(-4)}` : null);

    const attention: Attention[] = [];
    for (const { tx, pool, mint } of review) {
      attention.push({
        id: tx.id,
        level: "neg",
        kind: "needs_review",
        title: `${tx.kind === "open" ? "Açılış" : tx.kind === "add" ? "Ekleme" : "İşlem"} yarıda kaldı${name(mint, pool) ? ` · ${name(mint, pool)}` : ""}`,
        detail: "Bir kısmı zincire gitti. Cüzdanı ve pozisyonu kontrol edin; bot bu işi tekrar göndermez.",
        at: tx.createdAt.toISOString(),
        href: tx.positionId ? "/portfolio" : "/copy",
      });
    }
    const failedTotal = failed.reduce((s, r) => s + r.n, 0);
    if (failedTotal > 0) {
      const top = [...failed].sort((a, b) => b.n - a.n)[0]!;
      attention.push({
        id: "failed24h",
        level: failedTotal >= 3 ? "neg" : "warn",
        kind: "failed",
        title: `Son 24 saatte ${failedTotal} başarısız işlem`,
        detail: null,
        reason: top.reason,
        at: failed.reduce<Date | null>((m, r) => (!m || new Date(r.last) > m ? new Date(r.last) : m), null)?.toISOString() ?? null,
        href: "/copy",
      });
    }
    for (const { tx } of retrying) {
      attention.push({
        id: tx.id,
        level: "warn",
        kind: "tokens_left",
        title: "Token satılamadı, tekrar deneniyor",
        detail: tx.error ? tx.error.slice(0, 140) : null,
        at: tx.updatedAt.toISOString(),
        href: "/copy",
      });
    }
    const risk = riskRow[0];
    const spent = BigInt(spentRow[0]?.spent ?? "0");
    const limit = risk?.maxSolPerDay ?? null;
    if (limit && limit > 0n && spent * 10n >= limit * 9n) {
      attention.push({
        id: "daily_limit",
        level: spent >= limit ? "neg" : "warn",
        kind: "daily_limit",
        title: spent >= limit ? "Günlük limit doldu: yeni açılış yok" : "Günlük limitin %90'ı kullanıldı",
        detail: `${(Number(spent) / 1e9).toFixed(3)} / ${(Number(limit) / 1e9).toFixed(3)} SOL (UTC gün başından)`,
        at: null,
        href: "/settings#limits",
      });
    }

    return {
      mode: config.mode,
      activeLeaders: activeCount[0]?.n ?? 0,
      spentTodaySol: Number(spent) / 1e9,
      maxSolPerDay: sol(limit),
      reserveSol: config.SOL_RESERVE_LAMPORTS / 1e9,
      attention,
      activity: recent.map(({ tx, pool, mint, leader }) => ({
        id: tx.id,
        at: tx.createdAt.toISOString(),
        kind: tx.kind,
        status: tx.status,
        reason: tx.reason,
        solDelta: sol(tx.solDelta),
        signature: tx.signature,
        token: name(mint, pool),
        pool,
        positionId: tx.positionId,
        source: leader ?? (tx.positionId ? "manual" : null),
      })),
    };
  });
}
