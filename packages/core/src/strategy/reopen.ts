import type { OpenJob } from "../queues.js";

/**
 * AUTO reopen (Met Flipper's "Auto" badge): a position we opened on request can open again in the same pool,
 * with the same settings, after the bot closes it. Stored on the position as `auto_reopen`.
 * - Only after exits that don't say "this token is falling": take profit, trailing stop, out of range above.
 *   Never after a stop loss / hard stop, never after a manual close or the leader's exit.
 * - fixed: the same SOL as the first open; dynamic: what the position was worth when it closed (compounding).
 * - requestId is derived from the closed position, so one close can never reopen twice.
 * Kill switch, loss limit, per-tx limit and balance checks of the normal open still apply.
 */
export interface AutoReopen {
  left: number;
  sizing: "fixed" | "dynamic";
  job: Omit<OpenJob, "requestId" | "autoReopen">;
}

export const REOPEN_AFTER = ["take_profit", "trailing_stop", "out_of_range_above"] as const;
/** Wait before reopening: the closing token sale (swap-back) and the chain settle first. */
export const REOPEN_DELAY_MS = 60_000;
export const MAX_AUTO_REOPEN = 50;

export function autoReopenFrom(j: OpenJob): AutoReopen | null {
  if (!j.autoReopen || !(j.autoReopen.left > 0)) return null;
  const { requestId: _r, autoReopen: _a, chatId: _c, ...job } = j;
  return { left: Math.min(MAX_AUTO_REOPEN, Math.floor(j.autoReopen.left)), sizing: j.autoReopen.sizing === "dynamic" ? "dynamic" : "fixed", job };
}

export function reopenJob(a: unknown, positionId: string, reason: string | null, closedValueLamports: number | null): OpenJob | null {
  const r = a as AutoReopen | null;
  if (!r || !r.job || !(r.left > 0)) return null;
  if (!REOPEN_AFTER.includes(reason as (typeof REOPEN_AFTER)[number])) return null;
  const lamports = r.sizing === "dynamic" && closedValueLamports && closedValueLamports > 0 ? String(Math.floor(closedValueLamports)) : r.job.lamports;
  return { ...r.job, requestId: `reopen_${positionId}`, lamports, autoReopen: { left: r.left - 1, sizing: r.sizing } };
}
