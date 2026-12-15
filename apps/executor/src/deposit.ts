import type { BuiltTxs } from "@binflip/core";

/**
 * Deposit slippage for DLMM adds/opens. The SDK turns it into a max active-bin move of
 * ceil(pct / (binStep / 100)) bins; 1% was a single bin on 100-step pools, so fast meme pools
 * (and our own zap buy, which moves the price just before the deposit) made deposits fail
 * on chain with ExceededBinSlippageTolerance (6004) and left half-done opens.
 * A one-sided SOL bid-ask below the price is not harmed by a few bins of movement.
 */
export const DEPOSIT_SLIPPAGE_PCT = 5;

/** A send that failed at a given transaction of a built set (0 = nothing of the set landed). */
export class StepError extends Error {
  constructor(
    readonly step: number,
    readonly cause: unknown,
  ) {
    super((cause as Error)?.message ?? String(cause));
    this.name = "StepError";
  }
}

/** Meteora's price-moved errors: bin slippage (6004 / 0x1774) and amount slippage (6003 / 0x1773). */
export function isSlippageFailure(err: unknown): boolean {
  const e = err instanceof StepError ? err.cause : err;
  const text = `${(e as Error)?.message ?? ""} ${((e as { logs?: string[] })?.logs ?? []).join(" ")}`;
  return /"Custom":600[34]\b|0x177[34]\b|Exceeded(Bin|Amount)SlippageTolerance/.test(text);
}

/**
 * Build and send a deposit; if its FIRST transaction failed because the price moved, nothing of it
 * landed, so it is rebuilt against the new price and sent again (at most `tries` times in all).
 * A failure at a later transaction (part of a chunked add landed) is never retried: that would deposit twice.
 */
export async function sendRebuilding(
  build: () => Promise<BuiltTxs>,
  send: (built: BuiltTxs) => Promise<string | null>,
  onRetry?: (attempt: number, err: unknown) => void,
  tries = 3,
): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send(await build());
    } catch (err) {
      if (attempt >= tries || !(err instanceof StepError) || err.step !== 0 || !isSlippageFailure(err)) throw err;
      onRetry?.(attempt, err);
    }
  }
}
