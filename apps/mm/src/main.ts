import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  ShadowBook,
  SolanaRpc,
  decodeLbPair,
  decodeMeteoraTx,
  runService,
  type DecodedEvent,
  type DecodedIx,
  type MmRange,
  type RawTransaction,
  wsUrlFromHttp,
  DlmmTxBuilder,
  KeystoreSigner,
  TxSender,
  createConnection,
  readPassphraseFile,
} from "@binflip/core";
import { AccountWatcher } from "./accountWatcher.js";
import { LiveMm, waitAtMost } from "./live.js";
import { serviceTick } from "./tick.js";
import { leaderEvents, liveOpenAllowed } from "./leaderEvents.js";
import { LeaderFeed, feedStateFile, pollAll } from "./leaderFeed.js";
import { LeaderDiscovery, engineShape, walletToDrop, type FoundLeader, type ParsedTx } from "./leaderDiscovery.js";
import { SlotGate } from "./slotGate.js";
import { parseMmConfig, type MmConfig } from "./config.js";
import { WriterLock, pruneJsonl } from "./writerLock.js";
import { Readiness, closeAllMtime, ourPoolAges, writeStatus } from "./status.js";
import { ScoutBook } from "./scoutBook.js";
import { FeeMeter } from "./feeMeter.js";
import { fetchUniverse, scoutDecision } from "./scoutLoop.js";
import { SCOUT_RULES_V0, SCOUT_RULES_V1, SCOUT_RULES_V1X, SCOUT_RULES_V2 } from "./scout.js";
import { randomUUID } from "node:crypto";
import { PublicKey } from "@solana/web3.js";

/**
 * SkySpeedBot (code name: mm) — İlginç (BviQ) market-making engine, SHADOW mode.
 *
 * Mirrors the leader's open positions, reads each pool's active bin every MM_TICK_MS,
 * runs the engine (packages/core/src/mm) and scores every leader rebalance against our
 * own decision. Sends no transactions. Output: JSONL in MM_OUT_DIR + a stats line per minute.
 */
let cfg: MmConfig;
try {
  cfg = parseMmConfig(process.env);
} catch (err) {
  console.error((err as Error).message);
  process.exit(78); // EX_CONFIG: like Binflip's config gate, before anything can trade
}
const LEADERS = cfg.leaders;
const TICK_MS = cfg.tickMs;
const TX_POLL_MS = cfg.txPollMs;
const OUT_DIR = cfg.outDir;
const STATS_MS = cfg.statsMs;
/** Pool reads: WebSocket push (MM_WS=1, default) + this poll as a fallback. */
const USE_WS = cfg.ws;
const COMMITMENT = cfg.commitment;

await runService("mm", async ({ config, log }) => {
  // Live needs BOTH Binflip's live gates (DRY_RUN=0 + LIVE_CONFIRMED=1) AND MM_LIVE=1.
  const wantLive = cfg.live;
  const closeAllPath = process.env.MM_CLOSE_ALL_FILE ?? path.join(OUT_DIR, "CLOSE_ALL");
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const runId = randomUUID(), startedAt = Date.now();
  const lock = new WriterLock(OUT_DIR, 30_000, runId); // the lock heartbeat names the running run (stopwait checks it)
  lock.acquire(); // one writer per data directory, before any state is read
  // No NEW opens while data is stale, and none before the first successful leader read: the health
  // check gives a 60 s start-up grace, the opens gate does not.
  const readiness = new Readiness(cfg.staleMs);
  const trackedPoolAges = (): number[] => ourPoolAges(live?.pools() ?? [], (p) => gate.ageMs(p));
  const staleNow = (): string | null => readiness.staleness(trackedPoolAges()); // evaluated at each open, not cached
  if (config.mode === "live" && !wantLive) throw new Error("live mode without MM_LIVE=1: refusing (set MM_LIVE=1 to trade, or DRY_RUN=1 for shadow only)");
  if (wantLive && config.mode !== "live") throw new Error("MM_LIVE=1 needs DRY_RUN=0 and LIVE_CONFIRMED=1");
  const rpc = new SolanaRpc(config.SOLANA_RPC_URL, { retries: 6, timeoutMs: 20_000 });
  // The leader's transactions can come from a separate (paid) RPC: the public one served a stale
  // signature list for ~16 h on 1-2 Dec without an error. Pool reads stay on SOLANA_RPC_URL.
  const leaderRpc = process.env.MM_LEADER_RPC_URL ? new SolanaRpc(process.env.MM_LEADER_RPC_URL, { retries: 6, timeoutMs: 20_000 }) : rpc;
  const shadow = new ShadowBook();
  // Independent scout (MM_SCOUT=1, shadow only): its own virtual positions, fed by the same pool reads.
  const scoutOn = process.env.MM_SCOUT === "1";
  if (scoutOn && wantLive) throw new Error("MM_SCOUT=1 is shadow-only: refusing in live mode");
  // the scout's virtual positions survive restarts (MM_OUT_DIR/scout-book.json, saved after every change)
  // v0 (reference) and, with MM_SCOUT_V1=1, v1 side by side on the same snapshots and ticks; each
  // variant has its own records (scout / scout-v1) and its own persisted book.
  // MM_SCOUT_FEE=1: a bin-level fee meter per variant (measures only; the scout decides as before)
  const feeOn = scoutOn && process.env.MM_SCOUT_FEE === "1";
  const makeScout = (kind: string, file: string, idPrefix: string) => {
    const meter = feeOn ? new FeeMeter() : null;
    const save = () => {
      try {
        fs.writeFileSync(file + ".tmp", JSON.stringify(b.snapshot(Math.floor(Date.now() / 1000))));
        fs.renameSync(file + ".tmp", file);
      } catch (err) { log.error({ err: (err as Error).message, kind }, "scout book save failed"); }
    };
    const b: ScoutBook = new ScoutBook((e) => {
      const extra = e.kind === "exit" ? meter?.final(e.id) ?? null : null;
      write(kind, { ...(e as unknown as Record<string, unknown>), ...(extra ?? {}) });
      if (e.kind !== "resume") save();
    }, 3, idPrefix);
    return { b, save, file, kind, meter };
  };
  const scouts = scoutOn
    ? [
      { ...makeScout("scout", path.join(OUT_DIR, "scout-book.json"), "v"), rules: SCOUT_RULES_V0 },
      ...(process.env.MM_SCOUT_V1 === "1" ? [{ ...makeScout("scout-v1", path.join(OUT_DIR, "scout-v1-book.json"), "w"), rules: SCOUT_RULES_V1 }] : []),
      ...(process.env.MM_SCOUT_V2 === "1" ? [{ ...makeScout("scout-v2", path.join(OUT_DIR, "scout-v2-book.json"), "u"), rules: SCOUT_RULES_V2 }] : []),
      // v1x: v1's picks with a 2–3 lot entry on the top scores (virtual sizing test)
      ...(process.env.MM_SCOUT_V1X === "1" ? [{ ...makeScout("scout-v1x", path.join(OUT_DIR, "scout-v1x-book.json"), "s"), rules: SCOUT_RULES_V1X }] : []),
    ]
    : [];
  const scout = scouts[0]?.b ?? null;
  const book = {
    pools: () => [...new Set([...shadow.pools(), ...scouts.flatMap((s) => s.b.pools())])],
    onTick: (pool: string, active: number, t: number, slot?: number) => { for (const s of scouts) s.b.onTick(pool, active, t); return shadow.onTick(pool, active, t, slot); },
    checkExits: (t: number) => shadow.checkExits(t),
  };
  let live: LiveMm | null = null;
  if (wantLive) {
    if (!config.KEYSTORE_PATH || !config.KEYSTORE_PASSPHRASE_FILE) throw new Error("MM_LIVE=1 needs KEYSTORE_PATH and KEYSTORE_PASSPHRASE_FILE");
    const signer = KeystoreSigner.fromFile(config.KEYSTORE_PATH, readPassphraseFile(config.KEYSTORE_PASSPHRASE_FILE));
    await signer.selfTest();
    const conn = createConnection(config.SOLANA_RPC_URL, config.SOLANA_WS_URL);
    const owner = new PublicKey(signer.publicKey);
    live = new LiveMm(new DlmmTxBuilder(conn, owner), new TxSender(conn, signer), owner, {
      lotLamports: cfg.lotLamports,
      maxPositions: cfg.maxPositions,
      familyMax: cfg.familyMax || undefined,
      onePerPool: LEADERS.length > 1 || cfg.leaderFunders.length > 0, // the operator's wallets open the same pool within seconds
      reserveLamports: cfg.reserveLamports,
      slippageBins: cfg.slippageBins,
      priorityMicroLamports: cfg.priorityMicroLamports,
      stale: staleNow,
      idleSec: cfg.idleExitSec || undefined,
      maxLossLamports: cfg.maxLossLamports || undefined,
      stuckCloseSec: cfg.stuckCloseMin ? cfg.stuckCloseMin * 60 : undefined,
      closeEmptyAccountsMs: cfg.closeEmptyAccountsMin ? cfg.closeEmptyAccountsMin * 60_000 : undefined,
      stateFile: path.join(OUT_DIR, "live-state.json"),
      killFile: process.env.MM_KILL_FILE ?? path.join(OUT_DIR, "STOP"),
      closeAllFile: process.env.MM_CLOSE_ALL_FILE ?? path.join(OUT_DIR, "CLOSE_ALL"),
      sellFile: process.env.MM_SELL_FILE ?? path.join(OUT_DIR, "SELL.json"),
    }, log, (kind, obj) => write(kind, obj));
    const balance = await conn.getBalance(owner);
    log.warn({ wallet: signer.publicKey, balanceSol: balance / 1e9, lotSol: Number(cfg.lotLamports) / 1e9, reserveSol: Number(cfg.reserveLamports) / 1e9, maxPositions: cfg.maxPositions, maxLossSol: cfg.maxLossLamports ? Number(cfg.maxLossLamports) / 1e9 : "off", stuckCloseMin: cfg.stuckCloseMin || "off" }, "LIVE: mm will send transactions");
  }
  const binSteps = new Map<string, number>();

  // Daily JSONL files, pruned after MM_KEEP_DAYS. A failed write (disk full) is logged, never
  // fatal: trading state lives in the state files, these are records.
  const day = () => new Date().toISOString().slice(0, 10);
  let writeErrors = 0, lastWriteErrorLog = 0;
  const GZ_KINDS = new Set(["scout-universe"]); // large: one gzip member per line (zcat reads them all)
  const write = (kind: string, obj: unknown) => {
    try {
      const line = JSON.stringify(obj) + "\n";
      if (GZ_KINDS.has(kind)) fs.appendFileSync(path.join(OUT_DIR, `${kind}.${day()}.jsonl.gz`), zlib.gzipSync(line));
      else fs.appendFileSync(path.join(OUT_DIR, `${kind}.${day()}.jsonl`), line);
    } catch (err) {
      writeErrors++;
      if (Date.now() - lastWriteErrorLog > 60_000) { lastWriteErrorLog = Date.now(); log.error({ err: (err as Error).message, writeErrors }, "record write failed"); }
    }
  };
  const pruned = pruneJsonl(OUT_DIR, cfg.keepDays);
  if (pruned.length) log.info({ pruned: pruned.length }, "old record files removed");
  // after write() exists: restore emits a resume record per position
  for (const s of scouts) {
    if (!fs.existsSync(s.file)) continue;
    try { s.b.restore(JSON.parse(fs.readFileSync(s.file, "utf8")), Math.floor(Date.now() / 1000)); }
    catch (err) { log.error({ err: (err as Error).message, kind: s.kind }, "scout book unreadable: starting empty"); }
  }


  // ── pool state ──────────────────────────────────────────────────────────────
  async function readPools(pools: string[]): Promise<Map<string, { activeId: number; binStep: number; slot: number }>> {
    const out = new Map<string, { activeId: number; binStep: number; slot: number }>();
    for (let i = 0; i < pools.length; i += 100) {
      const chunk = pools.slice(i, i + 100);
      const res = await rpc.call<{ context: { slot: number }; value: Array<{ data: [string, string] } | null> }>("getMultipleAccounts", [
        chunk,
        { encoding: "base64", commitment: COMMITMENT },
      ]);
      res.value.forEach((acc, j) => {
        if (!acc) return;
        try {
          const s = decodeLbPair(Buffer.from(acc.data[0], "base64"));
          out.set(chunk[j]!, { ...s, slot: res.context.slot });
          binSteps.set(chunk[j]!, s.binStep);
        } catch (err) {
          log.debug({ err, pool: chunk[j] }, "lb pair decode failed");
        }
      });
    }
    return out;
  }

  async function binStepOf(pool: string): Promise<number | undefined> {
    if (!binSteps.has(pool)) await readPools([pool]);
    return binSteps.get(pool);
  }

  // ── leader transactions ─────────────────────────────────────────────────────
  // Durable feed (cursor + replay guard persisted; paged history; unreadable txs parked and
  // retried without blocking) → leaderEvents (strict open matching) → shadow book + live.
  async function handleTx(tx: RawTransaction, info: { signature: string; slot: number; late: boolean }, LEADER: string): Promise<void> {
    if ((tx.meta as { err?: unknown } | null)?.err) return;
    const blockTime = (tx as { blockTime?: number | null }).blockTime ?? undefined;
    const t = blockTime ?? Math.floor(Date.now() / 1000); // shadow scoring only; live opens need a real block time
    for (const ev of leaderEvents(decodeMeteoraTx(tx), LEADER)) {
      if (ev.kind === "rebalance") {
        const bs = await binStepOf(ev.pool);
        if (!bs) continue;
        const cmp = shadow.onLeaderRebalance({ position: ev.position, pool: ev.pool, binStep: bs, t, slot: tx.slot, active: ev.active, old: ev.old, next: ev.next });
        write("compare", { sig: info.signature, late: info.late || undefined, ...cmp });
      } else if (ev.kind === "close") {
        if (live) {
          // The close intent is persisted synchronously inside the call (before its first await). The
          // close itself (and the sale after it) is waited for only briefly: up to ~4 min on a slow
          // chain would hold up every followed wallet's feed, and opens are copied only while fresh.
          const closing = live.onLeaderClose(ev.position);
          closing.catch((err) => log.warn({ err: (err as Error).message, position: ev.position }, "live: close failed (retried by the tick)"));
          if (!(await waitAtMost(closing, cfg.closeWaitMs))) write("live", { t: Math.floor(Date.now() / 1000), kind: "close_continues_in_background", leaderPosition: ev.position, waitedMs: cfg.closeWaitMs });
        }
        const closed = shadow.onClose(ev.position, t);
        if (closed) {
          write("leader", { t, sig: info.signature, leader: feeds.length > 1 ? LEADER : undefined, kind: "close", position: ev.position });
          write("exits", { sig: info.signature, ...closed.exit });
        }
      } else if (!shadow.has(ev.position)) {
        const bs = await binStepOf(ev.pool);
        if (!bs) continue;
        lastOpenAt.set(LEADER, t);
        write("leader", { t, sig: info.signature, leader: feeds.length > 1 ? LEADER : undefined, kind: "open", position: ev.position, pool: ev.pool, binStep: bs, lower: ev.lower, width: ev.width, side: ev.side, amountX: ev.amountX.toString(), amountY: ev.amountY.toString(), blockTime: blockTime ?? null, late: info.late || undefined });
        if (ev.side === "sol" || ev.side === "token") shadow.onOpen({ position: ev.position, pool: ev.pool, binStep: bs, range: { lower: ev.lower, upper: ev.lower + ev.width - 1, side: ev.side }, t, slot: tx.slot });
        // a wallet found through the funding wallets is copied only while it opens like the engine
        const shapeOk = !discovery?.isFound(LEADER) || engineShape(ev.width, bs);
        if (!shapeOk) write("leaders", { t, kind: "open_not_engine_shape", leader: LEADER, sig: info.signature, position: ev.position, pool: ev.pool, binStep: bs, width: ev.width });
        if (live && shapeOk && liveOpenAllowed(ev, blockTime, Math.floor(Date.now() / 1000), info.late)) void live.onLeaderOpen({ leaderPosition: ev.position, pool: ev.pool, t: blockTime!, family: familyOf(LEADER) });
      }
    }
  }

  // One durable feed per followed wallet, each with its own state file (feedStateFile). Positions
  // are keyed by the leader's position address, which is unique across wallets, so the shadow book
  // and the live engine need no change.
  const makeFeed = (LEADER: string, file: string) => new LeaderFeed(
    {
      getSignaturesForAddress: (a, o) => leaderRpc.getSignaturesForAddress(a, o) as never,
      getTransaction: (sig) => leaderRpc.getTransaction(sig) as never,
      health: async () => { await leaderRpc.call("getSlot", [{ commitment: "confirmed" }]); },
    },
    LEADER,
    file,
    (tx, info) => handleTx(tx as unknown as RawTransaction, info, LEADER),
    {
      onUnreadable: (signature, tries) => {
        log.warn({ leader: LEADER, signature, tries }, "leader tx never became readable; reconciling copied positions from chain");
        write("skipped", { t: Math.floor(Date.now() / 1000), leader: LEADER, signature, tries });
        void live?.reconcileLeaderPositions("unreadable_tx");
      },
      onGap: (fetched) => {
        log.warn({ leader: LEADER, fetched }, "leader history longer than the page limit; reconciling copied positions from chain");
        void live?.reconcileLeaderPositions("history_gap");
      },
    },
  );
  // mutable: wallets found through the funding wallets are added (and idle ones dropped) at runtime
  const feeds: LeaderFeed[] = LEADERS.map((LEADER, i) => makeFeed(LEADER, feedStateFile(OUT_DIR, LEADERS, i)));
  const followedWallets = () => feeds.map((f) => f.state.leader!);
  /** Follow one more wallet. `fromSig`: its history is read from that signature on (the funding). */
  const follow = (wallet: string, fromSig?: string) => {
    if (followedWallets().includes(wallet)) return;
    const file = path.join(OUT_DIR, `leader-feed.${wallet.slice(0, 8)}.json`);
    if (fromSig && !fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ leader: wallet, cursor: fromSig, seen: [], retry: [] }));
    feeds.push(makeFeed(wallet, file));
  };
  const unfollow = (wallet: string) => {
    const i = feeds.findIndex((f) => f.state.leader === wallet);
    if (i >= 0) feeds.splice(i, 1);
  };
  /** Owners of the leader positions we hold a copy of (read on chain; PositionV2 owner at byte 40). null = unknown. */
  const heldOwners = async (): Promise<Set<string> | null> => {
    const keys = live?.leaderPositions() ?? [];
    if (!keys.length) return new Set();
    try {
      const res = await rpc.call<{ value: Array<{ data: [string, string] } | null> }>("getMultipleAccounts", [keys.slice(0, 100), { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 40, length: 32 } }]);
      return new Set(res.value.filter((a): a is { data: [string, string] } => !!a).map((a) => new PublicKey(Buffer.from(a.data[0], "base64")).toBase58()));
    } catch (err) {
      log.warn({ err: (err as Error).message }, "leader position owners unreadable: no wallet is dropped");
      return null;
    }
  };
  const lastOpenAt = new Map<string, number>();
  const addedAt = new Map<string, number>();

  // Automatic leader discovery (MM_LEADER_FUNDERS): a fresh wallet funded by the operator's
  // funding wallet becomes a leader from its funding signature on (leaderDiscovery.ts).
  const discovery = cfg.leaderFunders.length
    ? new LeaderDiscovery(
      {
        getSignaturesForAddress: (a, o) => leaderRpc.getSignaturesForAddress(a, o) as never,
        getParsedTransaction: (sig) => leaderRpc.call<ParsedTx | null>("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]),
      },
      { funders: cfg.leaderFunders, minLamports: Number(cfg.fundMinLamports), stateFile: path.join(OUT_DIR, "leader-discovery.json"), lookbackSec: cfg.funderLookbackSec },
      async (l: FoundLeader) => {
        // from the funding on if it is recent (its first opens are copied); a funding found late
        // (service was down) starts from now: opens older than 2 min are not copied anyway, and
        // reading hours of a busy wallet's history would hold up the other wallets' feeds
        const recent = l.addedAt - l.t < 600;
        follow(l.dest, recent ? l.sig : undefined);
        addedAt.set(l.dest, l.addedAt);
        log.warn({ wallet: l.dest, funder: l.funder, sol: l.lamports / 1e9, sig: l.sig }, "new leader wallet found through its funding: following it");
        write("leaders", { t: l.addedAt, kind: "leader_added", wallet: l.dest, funder: l.funder, sol: l.lamports / 1e9, sig: l.sig, from: recent ? "funding" : "now", followed: followedWallets() });
        if (feeds.length <= cfg.leadersMax) return;
        const held = await heldOwners();
        const drop = held ? walletToDrop(followedWallets(), lastOpenAt, addedAt, (w) => held.has(w), new Set([l.dest])) : null;
        if (!drop) {
          write("leaders", { t: l.addedAt, kind: "over_limit", followed: followedWallets(), why: held ? "every other wallet holds a copy" : "owners unreadable" });
          return;
        }
        unfollow(drop);
        discovery!.markDropped(drop, l.addedAt);
        log.warn({ wallet: drop }, "leader wallet dropped: over MM_LEADERS_MAX, least recently opening, no copy held");
        write("leaders", { t: l.addedAt, kind: "leader_dropped", wallet: drop, lastOpenAt: lastOpenAt.get(drop) ?? null, followed: followedWallets() });
      },
      (w) => followedWallets().includes(w),
      (kind, obj) => write(kind, obj),
    )
    : null;
  /** A leader's family: the funding wallet it was found through, or the wallet itself (configured by hand). */
  const familyOf = (wallet: string): string => discovery?.funderOf(wallet) ?? wallet;
  // A found wallet whose feed file is missing starts from its funding only if that is recent (as when it
  // is found): from an old funding it would page through hours of a busy wallet's history, holding up
  // the other feeds, to replay opens too old to copy. Its copies' closes are covered by the chain check.
  for (const l of discovery?.foundWallets ?? []) { follow(l.dest, Date.now() / 1000 - l.t < 600 ? l.sig : undefined); addedAt.set(l.dest, l.addedAt); }
  for (const f of feeds) if (f.discardedFrom) log.warn({ leader: f.state.leader, stateOf: f.discardedFrom }, "leader feed state belonged to another wallet: not used, following from now (old file kept as .bak)");
  const feedSum = (fn: (f: LeaderFeed) => number) => feeds.reduce((a, f) => a + fn(f), 0);
  const pollLeader = async () => {
    await pollAll(feeds); // ready only when EVERY followed wallet was read (a stalled one would hide its closes)
    if (readiness.leaderOk()) log.info("first successful leader read: new opens allowed (if pool data is fresh)");
  };
  await live?.reconcileLeaderPositions("startup");
  // Copies from before MM_MAX_PER_FAMILY have no family: read their leader position's owner on chain
  // (retried each minute until all are known; until then they count only toward MM_MAX_POSITIONS).
  const fillFamilies = async () => {
    const keys = live?.unknownFamilies() ?? [];
    if (!cfg.familyMax || !keys.length) return;
    const res = await rpc.call<{ value: Array<{ data: [string, string] } | null> }>("getMultipleAccounts", [keys.slice(0, 100), { encoding: "base64", commitment: "confirmed", dataSlice: { offset: 40, length: 32 } }]);
    const found = new Map<string, string>();
    res.value.forEach((a, i) => { if (a) found.set(keys[i]!, familyOf(new PublicKey(Buffer.from(a.data[0], "base64")).toBase58())); });
    const n = live!.assignFamilies(found);
    if (n) log.info({ assigned: n, families: live!.families() }, "families of earlier copies read from chain");
  };
  if (live && cfg.familyMax) await fillFamilies().catch((err) => log.warn({ err: (err as Error).message }, "families of earlier copies unreadable (retried)"));

  // ── loops ───────────────────────────────────────────────────────────────────
  let stopped = false;

  const gate = new SlotGate(); // one slot order for WS pushes and RPC polls
  const loop = (name: string, ms: number, fn: () => Promise<void>) => {
    (async () => {
      while (!stopped) {
        const t0 = Date.now();
        try {
          await fn();
        } catch (err) {
          log.warn({ err, loop: name }, "loop error");
        }
        await new Promise((r) => setTimeout(r, Math.max(0, ms - (Date.now() - t0))));
      }
    })();
  };
  if (live && cfg.familyMax) loop("families", 60_000, fillFamilies);


  // Push path: every pool change (a swap moving the active bin) runs the engine at once.
  const watcher = USE_WS
    ? new AccountWatcher(config.SOLANA_WS_URL ?? wsUrlFromHttp(config.SOLANA_RPC_URL), log, (pool, data, slot) => {
        try {
          const s = decodeLbPair(Buffer.from(data, "base64"));
          binSteps.set(pool, s.binStep);
          const now = Math.floor(Date.now() / 1000);
          if (!gate.accept(pool, slot || undefined)) return; // older than what we already acted on
          for (const d of book.onTick(pool, s.activeId, now, slot)) write("ours", { t: now, slot, pool, active: s.activeId, via: "ws", ...d });
          live?.onTick(pool, s.activeId);
          readiness.tickOk();
        } catch (err) {
          log.debug({ err, pool }, "ws decode failed");
        }
      }, COMMITMENT)
    : null;
  watcher?.start();

  loop("leader", TX_POLL_MS, pollLeader);
  if (discovery) {
    loop("leader-discovery", cfg.funderPollMs, () => discovery.poll());
    log.info({ funders: cfg.leaderFunders, minSol: Number(cfg.fundMinLamports) / 1e9, lookbackH: cfg.funderLookbackSec / 3600, max: cfg.leadersMax, followed: followedWallets() }, "automatic leader discovery on: fresh wallets funded by these wallets are followed");
  }
  if (scout) {
    const getJson = async (url: string) => {
      const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`${new URL(url).host} http ${r.status}`);
      return r.json();
    };
    loop("scout", 120_000, async () => {
      const universe = await fetchUniverse(getJson);
      const nowMs = Date.now(); // the same snapshot and moment for every variant
      for (const [i, s] of scouts.entries()) {
        await scoutDecision({
          book: s.b, universe, nowMs, write, rules: s.rules, kind: s.kind, writeUniverse: i === 0,
          activeOf: async (p) => (await readPools([p])).get(p)?.activeId,
          leaderPools: () => shadow.pools(), // recorded for comparison only
          obsExtra: s.meter ? (id) => s.meter!.final(id) : undefined,
        });
        s.save();
      }
    });
    if (feeOn) {
      const readAccounts = async (keys: string[]): Promise<Array<Buffer | null>> => {
        const out: Array<Buffer | null> = [];
        for (let i = 0; i < keys.length; i += 100) {
          const res = await rpc.call<{ value: Array<{ data: [string, string] } | null> }>("getMultipleAccounts", [keys.slice(i, i + 100), { encoding: "base64", commitment: COMMITMENT }]);
          for (const a of res.value) out.push(a ? Buffer.from(a.data[0], "base64") : null);
        }
        return out;
      };
      const feeMs = Math.max(2000, Number(process.env.MM_SCOUT_FEE_MS ?? 5000));
      loop("scout-fee", feeMs, async () => {
        const t = Math.floor(Date.now() / 1000);
        for (const s of scouts) await s.meter!.sync(s.b.open.values(), readAccounts, t);
      });
    }
    log.info({ maxPositions: scout.maxPositions, variants: scouts.map((s) => s.kind), binFee: feeOn }, "scout: independent pool selection on (shadow, virtual positions)");
  }
  loop("tick", TICK_MS, async () => {
    await serviceTick({ book, live, watcher, readPools, write, gate });
    readiness.tickOk();
  });
  const statsTimer = setInterval(() => {
    const stale = staleNow();
    const liveStatus = live?.status() ?? null;
    const s = { ...shadow.summary(), scoutOpen: scout?.pools().length ?? null, scoutV1Open: scouts[1]?.b.pools().length ?? null, liveOpen: live?.openCount ?? null, live: liveStatus, stale, writeErrors, leaderRetry: feedSum((f) => f.state.retry.length), leaderProviderErrors: Math.max(...feeds.map((f) => f.providerErrors)), leaderScanPending: feedSum((f) => f.state.scan?.collected.length ?? 0), wsConnected: watcher?.connected ?? null, wsNotifications: watcher?.notifications ?? null };
    log.info(s, "mm stats");
    write("stats", { t: Math.floor(Date.now() / 1000), ...s });
    if (liveStatus) {
      // What is still in flight, for CLOSE_ALL: stop only on a fresh record of THIS run that saw the
      // current request (stopwait.js / stopSafe). Atomic write.
      const requested = closeAllMtime(closeAllPath);
      try {
        writeStatus(path.join(OUT_DIR, "live-status.json"), { ...liveStatus, runId, startedAt, t: Date.now(), closeAll: requested !== null, closeAllRequestedAt: requested, ready: readiness.leaderEverOk && stale === null, notReadyWhy: stale, lastLeaderOkAt: readiness.leaderEverOk ? new Date(readiness.lastLeaderOk).toISOString() : null });
      } catch { /* the stats line has it too */ }
    }
  }, Math.min(STATS_MS, 10_000));


  log.info({ mode: live ? "LIVE" : "shadow", leader: LEADERS[0], leaders: followedWallets(), tickMs: TICK_MS, ws: USE_WS, commitment: COMMITMENT, outDir: OUT_DIR }, live ? "LIVE mode: following leader, transactions ARE sent" : "shadow mode: following leader, no transactions are sent");
  return {
    checks: {
      tick: async () => {
        if ((book.pools().length || live?.pools().length) && Date.now() - readiness.lastTickOk > 60_000) throw new Error("no pool read for 60s");
      },
      leader: async () => {
        // provider-wide failure (every read failing) is told apart from single parked txs
        const providerErrors = Math.max(...feeds.map((f) => f.providerErrors));
        if (providerErrors >= 3) throw new Error(`RPC provider failing: ${providerErrors} polls in a row`);
        if (Date.now() - readiness.lastLeaderOk > 60_000) throw new Error(`leader feed stalled for ${Math.round((Date.now() - readiness.lastLeaderOk) / 1000)} s`);
        const parked = feedSum((f) => f.state.retry.length);
        if (parked > 20) throw new Error(`${parked} leader txs parked (unreadable)`);
      },
      ready: async () => {
        // "running" vs "ready": not ready until the first successful leader read (and fresh data)
        // (live only: the shadow service opens nothing; its freshness is in the pools/leader checks)
        const why = live ? staleNow() : readiness.leaderEverOk ? null : "starting: no successful leader read yet";
        if (why) throw new Error(`not ready${live ? " for new opens" : ""}: ${why}`);
      },
      pools: async () => {
        const old = [...new Set([...book.pools(), ...(live?.pools() ?? [])])].filter((p) => gate.ageMs(p) > 120_000);
        if (old.length) throw new Error(`no fresh observation for 2 min: ${old.map((p) => p.slice(0, 8)).join(", ")}`);
      },
      live: async () => {
        const st = live?.status();
        if (st && ((st.oldestOpeningSec ?? 0) > 600 || (st.oldestCloseRequestSec ?? 0) > 900 || (st.oldestRebalanceInFlightSec ?? 0) > 600 || (st.oldestSaleSec ?? 0) > 3600 || (st.oldestRebalanceStuckSec ?? 0) > 900)) throw new Error(`live work stuck: ${JSON.stringify(st)}`);
      },
    },
    cleanups: [
      () => {
        stopped = true;
        clearInterval(statsTimer);
        lock.release();
        watcher?.close();
      },
    ],
  };
});
