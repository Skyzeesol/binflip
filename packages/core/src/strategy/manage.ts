import { binsForDrop, distribute, mergeBins, totalX, valueInY, type Bin, type Shape } from "./bins.js";
import { DEFAULT_RESHAPE_BINS, reshapeBinsFrom, shouldReshape } from "./hybrid.js";

/**
 * Position management decisions (HANDOFF §3). Pure: state in, decision out.
 * The manager service turns decisions into transactions (live) or applies
 * them to the virtual position (dry-run).
 */

export type ManagementMode = "mirror" | "staged_flip" | "bottom_flip" | "precision_hybrid";

export interface ExitRules {
  /** Close when PnL ≥ this (bps). null or ≤ 0 = off (a "TP 0" must never close every position at break-even). */
  takeProfitBps: number | null;
  /** Close when PnL ≤ −this (bps). null = off. */
  stopLossBps: number | null;
  /** Close when value falls this far below its peak (bps), once the peak is above entry. null = off. */
  trailingStopBps: number | null;
  /**
   * Stop after bounce: with this set, reaching the stop loss only ARMS the stop; the position closes when PnL
   * climbs this many points (bps) off the lowest PnL seen since ("wait for a reaction"). null = plain stop loss.
   */
  slBounceBps?: number | null;
  /** Hard stop: close at once when PnL ≤ −this (bps), bounce or not. Must be at least as deep as the stop loss. */
  hardStopBps?: number | null;
  /** Close when the price has stayed above the range (all SOL, earning nothing) this many minutes. null = off. */
  oorAboveMinutes?: number | null;
}

/**
 * Exit memory between reads (positions.exit_state). Advanced once per manager read by `advanceExitState`.
 * - armedLowBps: the stop-after-bounce is armed and this is the lowest PnL confirmed since (null = not armed).
 * - lastPnlBps: PnL on the previous read (lows and arming need two reads: one bad read never moves them).
 * - oorAboveSince: ms since when the price has been above the range (null = not above).
 */
export interface ExitState {
  armedLowBps: number | null;
  lastPnlBps: number | null;
  oorAboveSince: number | null;
}

export const EMPTY_EXIT_STATE: ExitState = { armedLowBps: null, lastPnlBps: null, oorAboveSince: null };

export function exitStateFrom(v: unknown): ExitState {
  const o = (v ?? {}) as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  return { armedLowBps: n(o.armedLowBps), lastPnlBps: n(o.lastPnlBps), oorAboveSince: n(o.oorAboveSince) };
}

/**
 * One read's worth of exit memory. Arming and every new low need the condition on two consecutive reads
 * (the higher of the two counts), so a single glitchy read can neither arm the stop nor drag its low down
 * (which would make a later "bounce" fire too early).
 */
export function advanceExitState(prev: ExitState, read: { pnlBps: number; activeId: number; upperBinId: number; now: number }, rawExits: ExitRules): ExitState {
  const e = normalizeExits(rawExits);
  const confirmed = prev.lastPnlBps === null ? null : Math.max(prev.lastPnlBps, read.pnlBps);
  let armedLowBps = prev.armedLowBps;
  if (e.stopLossBps === null || e.slBounceBps === null) armedLowBps = null;
  else if (armedLowBps === null) {
    if (confirmed !== null && confirmed <= -e.stopLossBps) armedLowBps = confirmed;
  } else if (confirmed !== null) armedLowBps = Math.min(armedLowBps, confirmed);
  const above = read.activeId > read.upperBinId;
  return { armedLowBps, lastPnlBps: read.pnlBps, oorAboveSince: above ? (prev.oorAboveSince ?? read.now) : null };
}

export interface FlipParams {
  /** Staged flip trigger: price drop from entry / last flip (bps). Default 1000 = 10% (user decision), per leader. */
  thresholdBps: number;
  /** Bins used for the ask side above price. Default: as many as were withdrawn (min 10). */
  askBins: number | null;
  /** Shape of the re-added token. Default bid-ask (concentrated away from price). */
  askShape: Shape;
  /** Precision Hybrid / RL: bins the price may move before reshaping (1–51, default 12). */
  reshapeBins: number;
  /**
   * Smallest flip worth its transaction fees (lamports of value moved). Below it the flip waits: the reference
   * stays put, so as the price keeps falling more bins turn to token and the flip grows past it. Default 0.02 SOL.
   */
  minFlipLamports: number;
  /** Where a down flip's token goes back in (see `askPlacement`). Default above_price (0 spread, as before). */
  sellStyle: SellStyle;
  /** Auto-rebalance (HawkFi swapless AR): move the whole range after the price. Default off. */
  ar: ArParams;
}

/**
 * HawkFi "Swapless Auto-rebalance" (Up only / Down only / Up or Down). When the price leaves the range,
 * the whole range moves to where the price is, same width, without swapping:
 * - up: price above the range → everything is SOL → it goes right below the new price.
 * - down: price below the range → everything is token → it goes right above the new price.
 * `bufferBins`: how far outside the range the price must be first. `cooldownMinutes`: wait after the
 * position's last action (HawkFi "AR Cooldown", 0 min – 24 h). Shape: the liquidity shape after the move.
 */
export type ArMode = "off" | "up" | "down" | "both";
export interface ArParams {
  mode: ArMode;
  bufferBins: number;
  cooldownMinutes: number;
  shape: Shape;
}
export const DEFAULT_AR: ArParams = { mode: "off", bufferBins: 0, cooldownMinutes: 0, shape: "bid_ask" };

export function arParamsFrom(p: Record<string, unknown> | null | undefined): ArParams {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const mode = p?.arMode;
  const shape = p?.arShape;
  return {
    mode: mode === "up" || mode === "down" || mode === "both" ? mode : "off",
    bufferBins: Math.min(100, Math.max(0, Math.round(n(p?.arBufferBins) ?? 0))),
    cooldownMinutes: Math.min(1440, Math.max(0, n(p?.arCooldownMinutes) ?? 0)),
    shape: shape === "spot" || shape === "curve" || shape === "bid_ask" ? shape : DEFAULT_AR.shape,
  };
}

/**
 * Sell styles (Met Flipper's naming):
 * - above_price: right above the current price (0 spread). Sells first on any bounce. Binflip's original behaviour.
 * - ladder: each batch one flip step above the bins it was bought in: every batch sells at about a threshold's profit.
 * - stack_to_entry: spread from right above the price up to the position's entry price.
 * - stretch_past_entry: like stack, but reaching past entry by 25% of the range width (at most 70 bins). Wider = more rent.
 */
export type SellStyle = "above_price" | "ladder" | "stack_to_entry" | "stretch_past_entry";
export const SELL_STYLES: SellStyle[] = ["above_price", "ladder", "stack_to_entry", "stretch_past_entry"];
/** Asks wider than this would take many transactions and much rent. */
export const MAX_ASK_BINS = 300;

export const DEFAULT_MIN_FLIP_LAMPORTS = 20_000_000;

export const DEFAULT_FLIP: FlipParams = {
  thresholdBps: 1000,
  askBins: null,
  askShape: "bid_ask",
  reshapeBins: DEFAULT_RESHAPE_BINS,
  minFlipLamports: DEFAULT_MIN_FLIP_LAMPORTS,
  sellStyle: "above_price",
  ar: DEFAULT_AR,
};

/** Read flip params from copy_settings.management_params, falling back to defaults. */
export function flipParamsFrom(p: Record<string, unknown> | null | undefined): FlipParams {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const shape = p?.askShape;
  return {
    thresholdBps: n(p?.flipThresholdBps) ?? DEFAULT_FLIP.thresholdBps,
    askBins: n(p?.askBins) ?? DEFAULT_FLIP.askBins,
    askShape: shape === "spot" || shape === "curve" || shape === "bid_ask" ? shape : DEFAULT_FLIP.askShape,
    reshapeBins: reshapeBinsFrom(p),
    minFlipLamports: Math.max(0, n(p?.minFlipLamports) ?? DEFAULT_MIN_FLIP_LAMPORTS),
    sellStyle: SELL_STYLES.includes(p?.sellStyle as SellStyle) ? (p!.sellStyle as SellStyle) : DEFAULT_FLIP.sellStyle,
    ar: arParamsFrom(p),
  };
}

export interface ManagedPosition {
  bins: Bin[];
  activeId: number;
  binStep: number;
  /** SOL put in (lamports), net of anything taken out. */
  depositedY: number;
  /** Fees claimed so far, in SOL lamports (count toward PnL). */
  claimedFeesY: number;
  /** Highest value seen (lamports, incl. claimed fees). */
  peakY: number;
  /** Active bin at first funding, and at the last flip. */
  entryActiveId: number;
  lastFlipActiveId: number | null;
  lowerBinId: number;
  upperBinId: number;
  /** Exit memory (stop after bounce, out-of-range timer), already advanced with this read. */
  exit?: ExitState;
  /** Clock for the out-of-range timer (ms). Defaults to Date.now(). */
  now?: number;
  /** Last confirmed action on the position (ms), for the auto-rebalance cooldown. */
  lastActionAt?: number | null;
}

export type CloseReason = "take_profit" | "stop_loss" | "stop_loss_bounce" | "hard_stop" | "trailing_stop" | "out_of_range_above";

export type Decision =
  | { do: "hold"; pnlBps: number; valueY: number }
  /** Precision Hybrid: redistribute as 50% spot + 50% bid-ask around `activeId` (range unchanged). */
  | { do: "reshape"; activeId: number; movedBins: number; pnlBps: number; valueY: number }
  | { do: "close"; reason: CloseReason; pnlBps: number; valueY: number }
  /** Auto-rebalance: everything out, same width back in on the other side of the CURRENT price (no swap). */
  | { do: "rebalance"; direction: "up" | "down"; from: number; to: number; shape: Shape; pnlBps: number; valueY: number }
  | {
      do: "flip";
      /**
       * staged / bottom: the price fell; token-only bins move ABOVE the price (side x).
       * back: the price came back up to where the last flip started; the SOL those asks turned into
       *       goes back BELOW the price in the same bins, in the original bid-ask shape (side y).
       */
      kind: "staged" | "bottom" | "back";
      /** x = token moves (down flips), y = SOL moves (back flip). */
      side: "x" | "y";
      /** Bins to withdraw (token-only bins for x, SOL-only bins for y). */
      withdraw: { from: number; to: number };
      tokenAmount: number;
      /** SOL (lamports) a back flip moves. */
      solAmount?: number;
      /** Where it goes back in: above price for x, below price for y. */
      ask: { from: number; to: number; shape: Shape };
      dropBps: number;
      pnlBps: number;
      valueY: number;
    };

export function pnlBps(s: ManagedPosition): { pnlBps: number; valueY: number } {
  const valueY = valueInY(s.bins, s.activeId, s.binStep) + s.claimedFeesY;
  const pnl = s.depositedY > 0 ? Math.round((valueY / s.depositedY - 1) * 10_000) : 0;
  return { pnlBps: pnl, valueY };
}

/**
 * Exits first (they protect capital), then flips.
 * Trailing stop only arms once the position has been in profit, so a fresh
 * position that dips is handled by the plain stop loss ("wait for a reaction").
 */
/** 0, negative or missing = off. Every TP/SL/trailing value passes through here before it is used. */
export function exitBps(v: number | null | undefined): number | null {
  return v === null || v === undefined || !Number.isFinite(v) || v <= 0 ? null : Math.round(v);
}

export const NO_EXITS: ExitRules = { takeProfitBps: null, stopLossBps: null, trailingStopBps: null };

export function normalizeExits(e: ExitRules): Required<ExitRules> {
  return {
    takeProfitBps: exitBps(e.takeProfitBps),
    stopLossBps: exitBps(e.stopLossBps),
    trailingStopBps: exitBps(e.trailingStopBps),
    slBounceBps: exitBps(e.slBounceBps),
    hardStopBps: exitBps(e.hardStopBps),
    oorAboveMinutes: exitBps(e.oorAboveMinutes),
  };
}

export function decide(s: ManagedPosition, mode: ManagementMode, rawExits: ExitRules, flip: FlipParams = DEFAULT_FLIP): Decision {
  const { pnlBps: pnl, valueY } = pnlBps(s);
  const exits = normalizeExits(rawExits);
  // No liquidity read in the bins (just opened and not visible yet, mid-flip, RPC lag, or really empty):
  // that is not a −100% loss, and there is nothing to flip. Never act on it.
  if (!(valueInY(s.bins, s.activeId, s.binStep) > 0) || !(s.depositedY > 0)) return { do: "hold", pnlBps: pnl, valueY };

  if (exits.takeProfitBps !== null && pnl >= exits.takeProfitBps) return { do: "close", reason: "take_profit", pnlBps: pnl, valueY };
  if (exits.hardStopBps !== null && pnl <= -exits.hardStopBps) return { do: "close", reason: "hard_stop", pnlBps: pnl, valueY };
  if (exits.stopLossBps !== null) {
    if (exits.slBounceBps === null) {
      if (pnl <= -exits.stopLossBps) return { do: "close", reason: "stop_loss", pnlBps: pnl, valueY };
    } else {
      // Stop after bounce: armed at the stop line, fires once PnL is `slBounceBps` above the lowest point since.
      const low = s.exit?.armedLowBps ?? null;
      if (low !== null && pnl >= low + exits.slBounceBps) return { do: "close", reason: "stop_loss_bounce", pnlBps: pnl, valueY };
    }
  }
  if (exits.trailingStopBps !== null && s.peakY > s.depositedY) {
    const fromPeak = Math.round((valueY / s.peakY - 1) * 10_000);
    if (fromPeak <= -exits.trailingStopBps) return { do: "close", reason: "trailing_stop", pnlBps: pnl, valueY };
  }
  if (exits.oorAboveMinutes !== null && s.activeId > s.upperBinId && s.exit?.oorAboveSince != null) {
    if ((s.now ?? Date.now()) - s.exit.oorAboveSince >= exits.oorAboveMinutes * 60_000) return { do: "close", reason: "out_of_range_above", pnlBps: pnl, valueY };
  }

  if (mode === "staged_flip") {
    const ref = s.lastFlipActiveId ?? s.entryActiveId;
    const needed = binsForDrop(flip.thresholdBps, s.binStep);
    if (ref - s.activeId >= needed) {
      // Only the bins the price fell through since the reference (entry / last flip): they were SOL and are token now.
      // Bins above the reference are the asks an earlier flip placed there; moving them down again would sell the
      // same tokens ever lower and squeeze the whole position against the price (seen live: ETHCH, 20 Dec).
      const tokenBins = s.bins.filter((b) => b.id > s.activeId && b.id <= ref && b.x > 0 && b.y === 0);
      if (tokenBins.length && tokenValue(tokenBins, s) >= flip.minFlipLamports) return flipDecision("staged", s, tokenBins, flip, ref, pnl, valueY);
    }
  }

  // Back flip (both flip modes): the price rose again by the same threshold from the last flip, i.e. it is back
  // where that flip started. The asks it passed are SOL again; put that SOL back below the price in the
  // original shape, so the position looks like before the flip and can flip down again.
  if ((mode === "staged_flip" || mode === "bottom_flip") && s.lastFlipActiveId !== null) {
    const needed = binsForDrop(flip.thresholdBps, s.binStep);
    if (s.activeId - s.lastFlipActiveId >= needed) {
      const solBins = s.bins.filter((b) => b.id > s.lastFlipActiveId! && b.id < s.activeId && b.y > 0 && b.x === 0);
      if (solBins.length && solBins.reduce((sum, b) => sum + b.y, 0) >= flip.minFlipLamports) {
        const from = solBins[0]!.id;
        const to = solBins[solBins.length - 1]!.id;
        return {
          do: "flip",
          kind: "back",
          side: "y",
          withdraw: { from, to },
          tokenAmount: 0,
          solAmount: solBins.reduce((sum, b) => sum + b.y, 0),
          ask: { from, to, shape: "bid_ask" },
          dropBps: Math.round((Math.pow(1 + s.binStep / 10_000, s.activeId - s.lastFlipActiveId) - 1) * 10_000),
          pnlBps: pnl,
          valueY,
        };
      }
    }
  }

  if (mode === "bottom_flip" && s.activeId < s.lowerBinId) {
    // Out of range below: everything is token. Withdraw all, re-add above with 0 spread.
    const tokenBins = s.bins.filter((b) => b.x > 0);
    if (tokenBins.length && totalX(s.bins) > 0 && tokenValue(tokenBins, s) >= flip.minFlipLamports) return flipDecision("bottom", s, tokenBins, flip, s.lastFlipActiveId ?? s.entryActiveId, pnl, valueY);
  }

  const ar = arDecision(s, flip.ar);
  if (ar) return { ...ar, pnlBps: pnl, valueY };

  if (mode === "precision_hybrid") {
    const ref = s.lastFlipActiveId ?? s.entryActiveId;
    if (shouldReshape(s.activeId, ref, s.lowerBinId, s.upperBinId, flip.reshapeBins)) {
      return { do: "reshape", activeId: s.activeId, movedBins: s.activeId - ref, pnlBps: pnl, valueY };
    }
  }

  return { do: "hold", pnlBps: pnl, valueY };
}

/** Auto-rebalance (see ArParams): where the range goes, or null. Works with every management mode. */
export function arDecision(s: ManagedPosition, ar: ArParams): { do: "rebalance"; direction: "up" | "down"; from: number; to: number; shape: Shape } | null {
  if (ar.mode === "off") return null;
  if (ar.cooldownMinutes > 0 && s.lastActionAt != null && (s.now ?? Date.now()) - s.lastActionAt < ar.cooldownMinutes * 60_000) return null;
  // Same width (at most MAX_ASK_BINS: wider moves cost many transactions and much rent).
  const width = Math.min(MAX_ASK_BINS, s.upperBinId - s.lowerBinId + 1);
  const funded = s.bins.filter((b) => b.x > 0 || b.y > 0);
  if (!funded.length || width < 1) return null;
  if ((ar.mode === "up" || ar.mode === "both") && s.activeId > s.upperBinId + ar.bufferBins) {
    // Above the range every bin is SOL; a token bin left means the read is odd: wait.
    if (funded.some((b) => b.x > 0)) return null;
    return { do: "rebalance", direction: "up", from: s.activeId - width, to: s.activeId - 1, shape: ar.shape };
  }
  if ((ar.mode === "down" || ar.mode === "both") && s.activeId < s.lowerBinId - ar.bufferBins) {
    if (funded.some((b) => b.y > 0)) return null;
    return { do: "rebalance", direction: "down", from: s.activeId + 1, to: s.activeId + width, shape: ar.shape };
  }
  return null;
}

/** Token in these bins valued at the current price (lamports): what a down flip would move. */
function tokenValue(bins: Bin[], s: ManagedPosition): number {
  return bins.reduce((sum, b) => sum + b.x, 0) * Math.pow(1 + s.binStep / 10_000, s.activeId);
}

/**
 * Where a down flip's token goes: always strictly above the active bin (single-sided token), at least 10 bins
 * wide, at most MAX_ASK_BINS. See `SellStyle`.
 */
export function askPlacement(
  style: SellStyle,
  a: { activeId: number; withdrawFrom: number; withdrawTo: number; entryId: number; rangeWidth: number; askBins: number | null; thresholdBins: number },
): { from: number; to: number } {
  const n = Math.max(10, a.askBins ?? a.withdrawTo - a.withdrawFrom + 1);
  const lo = a.activeId + 1;
  let from = lo;
  let to = lo + n - 1;
  if (style === "ladder") {
    // The batch was bought in withdrawFrom..withdrawTo; one threshold above that is its sell zone.
    from = Math.max(lo, a.withdrawFrom + a.thresholdBins);
    to = Math.max(from + 9, a.withdrawTo + a.thresholdBins);
  } else if (style === "stack_to_entry") {
    to = Math.max(to, a.entryId);
  } else if (style === "stretch_past_entry") {
    to = Math.max(to, a.entryId + Math.min(70, Math.round(a.rangeWidth * 0.25)));
  }
  return { from, to: Math.min(to, from + MAX_ASK_BINS - 1) };
}

/** The decided ask moved up so it starts above the price NOW (the price may have moved since the decision). */
export function askAbove(ask: { from: number; to: number }, activeId: number): { from: number; to: number } {
  const shift = Math.max(0, activeId + 1 - ask.from);
  return { from: ask.from + shift, to: ask.to + shift };
}

function flipDecision(kind: "staged" | "bottom", s: ManagedPosition, tokenBins: Bin[], flip: FlipParams, ref: number, pnl: number, valueY: number): Decision {
  const from = tokenBins[0]!.id;
  const to = tokenBins[tokenBins.length - 1]!.id;
  const ask = askPlacement(flip.sellStyle, {
    activeId: s.activeId,
    withdrawFrom: from,
    withdrawTo: to,
    entryId: s.entryActiveId,
    rangeWidth: s.upperBinId - s.lowerBinId + 1,
    askBins: flip.askBins,
    thresholdBins: binsForDrop(flip.thresholdBps, s.binStep),
  });
  return {
    do: "flip",
    kind,
    side: "x",
    withdraw: { from, to },
    tokenAmount: tokenBins.reduce((sum, b) => sum + b.x, 0),
    ask: { ...ask, shape: flip.askShape },
    dropBps: Math.round((1 - Math.pow(1 + s.binStep / 10_000, s.activeId - ref)) * 10_000),
    pnlBps: pnl,
    valueY,
  };
}

/** Apply a flip to a virtual position (dry-run and simulations). SOL bins below are untouched. */
export function applyFlip(s: ManagedPosition, d: Extract<Decision, { do: "flip" }>): ManagedPosition {
  const inRange = (b: Bin) => b.id >= d.withdraw.from && b.id <= d.withdraw.to;
  const withdrawn = (b: Bin) =>
    d.kind === "bottom" ? b.x > 0 : d.kind === "back" ? inRange(b) && b.y > 0 && b.x === 0 : inRange(b) && b.x > 0 && b.y === 0;
  const remaining = s.bins.filter((b) => !withdrawn(b));
  // Back flip: SOL below the price, more of it far from the price (bid-ask, near = the active bin).
  const ask =
    d.side === "y"
      ? distribute(d.solAmount ?? 0, d.ask.from, d.ask.to, d.ask.shape, "y", s.activeId)
      : distribute(d.tokenAmount, d.ask.from, d.ask.to, d.ask.shape, "x", d.ask.from);
  const bins = mergeBins(remaining, ask);
  return {
    ...s,
    bins,
    lastFlipActiveId: s.activeId,
    lowerBinId: Math.min(...bins.map((b) => b.id)),
    upperBinId: Math.max(...bins.map((b) => b.id)),
  };
}

/** Exit-rule columns as stored on positions / copy_settings / manual_settings. */
export interface ExitRuleColumns {
  takeProfitBps: number | null;
  stopLossBps: number | null;
  trailingStopBps: number | null;
  slBounceBps?: number | null;
  hardStopBps?: number | null;
  oorAboveMinutes?: number | null;
}

/** The rules from a row (positions, copy_settings, manual_settings), all of them. null row = no exits. */
export function exitRulesOf(r: ExitRuleColumns | null | undefined): ExitRules {
  if (!r) return NO_EXITS;
  return {
    takeProfitBps: r.takeProfitBps,
    stopLossBps: r.stopLossBps,
    trailingStopBps: r.trailingStopBps,
    slBounceBps: r.slBounceBps ?? null,
    hardStopBps: r.hardStopBps ?? null,
    oorAboveMinutes: r.oorAboveMinutes ?? null,
  };
}

/** The same rules as columns to snapshot onto a position (0 / negative stored as NULL = off). */
export function exitColumns(e: ExitRules) {
  const n = normalizeExits(e);
  return { takeProfitBps: n.takeProfitBps, stopLossBps: n.stopLossBps, trailingStopBps: n.trailingStopBps, slBounceBps: n.slBounceBps, hardStopBps: n.hardStopBps, oorAboveMinutes: n.oorAboveMinutes };
}

/** Close reasons in notifications (Turkish, fixed terms in English). */
export function closeReasonTr(r: string): string {
  return (
    {
      take_profit: "TP",
      stop_loss: "SL",
      stop_loss_bounce: "SL (dipten tepkide)",
      hard_stop: "hard stop",
      trailing_stop: "trailing stop",
      out_of_range_above: "aralığın üstünde süre dolması",
    } as Record<string, string>
  )[r] ?? r;
}
