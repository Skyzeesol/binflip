import fs from "node:fs";

/**
 * Automatic leader discovery through the operator's funding wallets.
 *
 * İlginç's operator rotates bot wallets every 1–2 days (A family: BviQ → 9BeSx → 6Dkp, funded
 * through GcEZ…; B family: HGhR → AhWZ → Fce8 → 3yUL → 5Gk3, through 3vc8…). Every rotation runs
 * the same way: the old wallet stops opening, a NEW wallet is funded from the family's funding
 * wallet, 3–26 min later it starts opening, the old one closes out and sends its SOL back.
 *
 * So: watch the funding wallets' outgoing SOL. A transfer of at least `minLamports` to a wallet
 * with no history from before the funding (a fresh wallet, not an exchange or an upstream wallet)
 * makes that wallet a leader, followed from the funding signature on. Only the operator can sign
 * for the funding wallet, so nobody else can plant a leader this way; the fresh-wallet check keeps
 * out the operator's own non-bot destinations. Opens of discovered wallets are additionally copied
 * only if they have the engine's shape (`engineShape`).
 */

export interface SigInfo { signature: string; blockTime?: number | null; err?: unknown }

export interface DiscoveryRpc {
  getSignaturesForAddress(address: string, opts: { limit?: number; until?: string; before?: string }): Promise<SigInfo[]>;
  /** jsonParsed transaction (null if not readable yet) */
  getParsedTransaction(signature: string): Promise<ParsedTx | null>;
}

export interface ParsedIx { program?: string; programId?: string; parsed?: { type?: string; info?: Record<string, unknown> } }
export interface ParsedTx {
  blockTime?: number | null;
  meta: { err?: unknown; innerInstructions?: Array<{ instructions: ParsedIx[] }> | null } | null;
  transaction: { message: { instructions: ParsedIx[] } };
}

export interface Funding { funder: string; dest: string; lamports: number; sig: string; t: number }

export interface FoundLeader extends Funding { addedAt: number; droppedAt?: number }

export interface DiscoveryState {
  v: 1;
  /** newest funding-wallet signature fully handled, per funding wallet */
  cursors: Record<string, string>;
  found: FoundLeader[];
  /** destinations that did not qualify (kept so they are not re-checked on every transfer) */
  rejected: Array<{ dest: string; funder: string; sig: string; why: string; t: number }>;
}

const SYSTEM = "11111111111111111111111111111111";

/** SOL transfers out of a funding wallet in one parsed transaction (top level and inner). */
export function fundingTransfers(tx: ParsedTx, sig: string, funders: ReadonlySet<string>, minLamports: number): Funding[] {
  if (!tx.meta || tx.meta.err) return [];
  const ixs = [...tx.transaction.message.instructions, ...(tx.meta.innerInstructions ?? []).flatMap((g) => g.instructions)];
  const out: Funding[] = [];
  for (const ix of ixs) {
    if (ix.program !== "system" && ix.programId !== SYSTEM) continue;
    const type = ix.parsed?.type, info = ix.parsed?.info;
    if (!info || (type !== "transfer" && type !== "transferWithSeed")) continue;
    const src = String(info.source ?? ""), dest = String(info.destination ?? ""), lamports = Number(info.lamports ?? 0);
    if (!funders.has(src) || !dest || !(lamports >= minLamports)) continue;
    out.push({ funder: src, dest, lamports, sig, t: tx.blockTime ?? Math.floor(Date.now() / 1000) });
  }
  return out;
}

/** The engine's open shape: one position `round(100 / binStep)` bins wide (at least 1). */
export function engineShape(width: number, binStep: number): boolean {
  return binStep > 0 && width === Math.max(1, Math.round(100 / binStep));
}

export interface DiscoveryOptions {
  funders: string[];
  minLamports: number;
  stateFile: string;
  /** a wallet with any signature older than (funding time − freshSec) is not a new bot wallet */
  freshSec?: number;
  /**
   * On the first poll of each run, also check the funding wallets' transfers of the last
   * `lookbackSec` (0 = start from now). A rotation that happened while the service was down or
   * before it was first started is found this way.
   */
  lookbackSec?: number;
  /** clock (seconds), for tests */
  now?: () => number;
}

export class LeaderDiscovery {
  state: DiscoveryState = { v: 1, cursors: {}, found: [], rejected: [] };
  private readonly funders: Set<string>;
  /** funding wallets whose lookback scan is done in this run */
  private readonly scanned = new Set<string>();
  /** failed reads per signature (in this run) */
  private readonly misses = new Map<string, number>();

  constructor(
    private readonly rpc: DiscoveryRpc,
    private readonly opts: DiscoveryOptions,
    /** a wallet that qualified; resolves once it is followed (the cursor advances only after) */
    private readonly onFound: (l: FoundLeader) => Promise<void>,
    /** is this wallet already followed (configured or found)? */
    private readonly followed: (wallet: string) => boolean,
    private readonly record: (kind: string, obj: Record<string, unknown>) => void = () => {},
  ) {
    this.funders = new Set(opts.funders);
    if (fs.existsSync(opts.stateFile)) {
      const s = JSON.parse(fs.readFileSync(opts.stateFile, "utf8")) as Partial<DiscoveryState>;
      if (s.v === 1) this.state = { v: 1, cursors: s.cursors ?? {}, found: s.found ?? [], rejected: s.rejected ?? [] };
    }
  }

  private save(): void {
    if (this.state.rejected.length > 500) this.state.rejected = this.state.rejected.slice(-500);
    fs.writeFileSync(this.opts.stateFile + ".tmp", JSON.stringify(this.state));
    fs.renameSync(this.opts.stateFile + ".tmp", this.opts.stateFile);
  }

  /** Wallets found earlier and not dropped since (to follow again after a restart). */
  get foundWallets(): FoundLeader[] {
    return this.state.found.filter((f) => f.droppedAt === undefined);
  }

  /** A found wallet is no longer followed (over the limit): not followed again after a restart. */
  markDropped(wallet: string, t: number): void {
    const f = this.state.found.find((x) => x.dest === wallet && x.droppedAt === undefined);
    if (!f) return;
    f.droppedAt = t;
    this.save();
  }

  /** The funding wallet a wallet was found through (dropped ones included: their copies may still be open). */
  funderOf(wallet: string): string | undefined {
    return this.state.found.find((f) => f.dest === wallet)?.funder;
  }

  isFound(wallet: string): boolean {
    return this.state.found.some((f) => f.dest === wallet);
  }

  /**
   * Fresh = nothing in the wallet's history before its funding except within `freshSec` of it: a
   * new bot wallet, not an exchange or an older wallet of anyone. Only the history BEFORE the
   * funding signature is read, so a found wallet that has been busy since (the service was down
   * during a rotation) is judged the same as one checked a minute after its funding.
   */
  async fresh(dest: string, fundedAt: number, fundingSig: string): Promise<{ ok: boolean; why?: string }> {
    const older = await this.rpc.getSignaturesForAddress(dest, { limit: 20, before: fundingSig });
    const limit = fundedAt - (this.opts.freshSec ?? 3600);
    if (older.some((s) => typeof s.blockTime === "number" && s.blockTime < limit)) return { ok: false, why: "has_older_history" };
    return { ok: true };
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Math.floor(Date.now() / 1000);
  }

  /**
   * Read a funding-wallet tx. null = not readable yet (stop, retry next poll). "skip" = a tx at
   * least 10 min old that failed 3 reads: some RPCs return null for a finalized tx for good, and
   * one such tx must not stop discovery forever; it is recorded and passed over.
   */
  private async readTx(funder: string, s: SigInfo): Promise<ParsedTx | null | "skip"> {
    const tx = await this.rpc.getParsedTransaction(s.signature);
    if (tx) return tx;
    const n = (this.misses.get(s.signature) ?? 0) + 1;
    this.misses.set(s.signature, n);
    if (n >= 3 && typeof s.blockTime === "number" && this.now() - s.blockTime >= 600) {
      this.record("leaders", { t: this.now(), kind: "funder_tx_unreadable", funder, sig: s.signature, txT: s.blockTime });
      return "skip";
    }
    return null;
  }

  /**
   * The lookback scan of one funding wallet: its transfers of the last `lookbackSec`, oldest
   * first, judged like new ones (`consider` skips wallets already followed, found or rejected for
   * that funding). An existing cursor is not moved (the normal poll goes on from it); without a
   * cursor the newest signature becomes the cursor. false = a tx was not readable (retried).
   */
  private async scanBack(funder: string): Promise<boolean> {
    const cutoff = this.now() - (this.opts.lookbackSec ?? 0);
    const sigs: SigInfo[] = [];
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const got = await this.rpc.getSignaturesForAddress(funder, { limit: 1000, ...(before ? { before } : {}) });
      sigs.push(...got);
      const last = got.at(-1);
      if (got.length < 1000 || !last || (typeof last.blockTime === "number" && last.blockTime < cutoff)) break;
      before = last.signature;
    }
    const window = sigs.filter((s) => typeof s.blockTime === "number" && s.blockTime >= cutoff);
    this.record("leaders", { t: this.now(), kind: "funder_lookback", funder, fromT: cutoff, sigs: window.length });
    for (const s of [...window].reverse()) {
      if (s.err) continue;
      const tx = await this.readTx(funder, s);
      if (tx === "skip") continue;
      if (!tx) return false;
      for (const f of fundingTransfers(tx, s.signature, this.funders, this.opts.minLamports)) await this.consider(f, "lookback");
    }
    if (!this.state.cursors[funder] && sigs[0]) {
      this.state.cursors[funder] = sigs[0].signature;
      this.save();
    }
    return true;
  }

  /**
   * One poll of every funding wallet. The first poll of each run checks the last `lookbackSec`
   * (scanBack); without a lookback, a funding wallet seen for the first time starts from "now". A
   * transaction that cannot be read stops that funding wallet's poll; it is retried next time.
   */
  async poll(): Promise<void> {
    for (const funder of this.funders) {
      if ((this.opts.lookbackSec ?? 0) > 0 && !this.scanned.has(funder)) {
        if (await this.scanBack(funder)) this.scanned.add(funder);
        continue;
      }
      const cursor = this.state.cursors[funder];
      if (!cursor) {
        const [newest] = await this.rpc.getSignaturesForAddress(funder, { limit: 1 });
        if (newest) { this.state.cursors[funder] = newest.signature; this.save(); }
        continue;
      }
      const sigs = await this.rpc.getSignaturesForAddress(funder, { limit: 1000, until: cursor });
      if (sigs.length === 1000) this.record("leaders", { t: Math.floor(Date.now() / 1000), kind: "funder_gap", funder, note: "1000+ new signatures: only the newest page is checked" });
      for (const s of [...sigs].reverse()) {
        if (!s.err) {
          const tx = await this.readTx(funder, s);
          if (!tx) return; // not readable yet: retry next poll, cursor stays before it
          if (tx !== "skip") for (const f of fundingTransfers(tx, s.signature, this.funders, this.opts.minLamports)) await this.consider(f);
        }
        this.state.cursors[funder] = s.signature;
        this.save();
      }
    }
  }

  private async consider(f: Funding, via: "poll" | "lookback" = "poll"): Promise<void> {
    if (this.funders.has(f.dest) || this.followed(f.dest) || this.isFound(f.dest)) return; // top-up of a known wallet
    // a wallet rejected at a funding is not re-checked at later ones; an EARLIER funding (seen by
    // a lookback) still is: a top-up after the first funding is rejected (the wallet has history
    // by then), the first funding is not
    if (this.state.rejected.some((r) => r.dest === f.dest && r.t <= f.t)) return;
    const fr = await this.fresh(f.dest, f.t, f.sig);
    if (!fr.ok) {
      this.state.rejected.push({ dest: f.dest, funder: f.funder, sig: f.sig, why: fr.why!, t: f.t });
      this.record("leaders", { kind: "funding_rejected", ...f, fundedAt: f.t, t: this.now(), why: fr.why, via });
      this.save();
      return;
    }
    const l: FoundLeader = { ...f, addedAt: this.now() };
    await this.onFound(l); // throws → cursor not advanced → retried next poll
    this.state.found.push(l);
    this.save();
    this.record("leaders", { kind: "leader_found", ...f, fundedAt: f.t, t: l.addedAt, via });
  }
}

/**
 * Which followed wallet to stop following when the list is over its limit: the one that opened
 * least recently (never = oldest), among those we hold no copy of. null if every wallet is busy.
 */
export function walletToDrop(
  wallets: readonly string[],
  lastOpenAt: ReadonlyMap<string, number>,
  addedAt: ReadonlyMap<string, number>,
  holds: (wallet: string) => boolean,
  keep: ReadonlySet<string>,
): string | null {
  const cands = wallets.filter((w) => !keep.has(w) && !holds(w));
  if (!cands.length) return null;
  const last = (w: string) => Math.max(lastOpenAt.get(w) ?? 0, addedAt.get(w) ?? 0);
  return cands.reduce((a, b) => (last(b) < last(a) ? b : a));
}
