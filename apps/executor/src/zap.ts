import type { Logger } from "@binflip/core";

/**
 * Where a job stands on chain, for its failure path: the position account it created, and the
 * token balance before its first zap buy. If the deposit after a zap fails, whatever the zap
 * bought is still in the wallet and no exit will ever measure it: `zapLeftover` finds it so it
 * can be sold back to SOL.
 */
export type Progress = { position: string | null; zap?: { mint: string; before: bigint } };

/** What a failed job's zap bought and left in the wallet (balance now − balance before the first zap). */
export async function zapLeftover(
  reader: { tokenBalance(mint: string): Promise<bigint> },
  progress: Progress,
  log?: Pick<Logger, "warn">,
): Promise<{ mint: string; amount: bigint } | null> {
  if (!progress.zap) return null;
  try {
    const amount = (await reader.tokenBalance(progress.zap.mint)) - progress.zap.before;
    return amount > 0n ? { mint: progress.zap.mint, amount } : null;
  } catch (err) {
    log?.warn({ err: (err as Error).message }, "could not read the zap leftover");
    return null;
  }
}
