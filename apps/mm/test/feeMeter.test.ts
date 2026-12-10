import { binArrayAddress, type BinState, type Bins } from "@binflip/core";
import { describe, expect, it } from "vitest";
import { FeeMeter, type MeterDecoders } from "../src/feeMeter.js";
import type { VirtualPosition } from "../src/scoutBook.js";

const Q64 = 1n << 64n;
const POOL = "7qqxVznunrtJKv4E9qvjJGnaLx4XbuNqKAY6WxwL9J8P";

/** A fake chain: buffers are JSON of either {active} (the pool) or {index} (a bin array of `world`). */
function world() {
  const w = { active: 0, bins: new Map<number, BinState>() };
  const dec: MeterDecoders = {
    activeId: (d) => JSON.parse(d.toString()).active,
    binArray: (d, into: Bins) => { const { index } = JSON.parse(d.toString()); for (const [b, s] of w.bins) if (Math.floor(b / 70) === index) into.set(b, { ...s }); },
  };
  const read = async (keys: string[]) => keys.map((k) => {
    if (k === POOL) return Buffer.from(JSON.stringify({ active: w.active }));
    for (const i of [-1, 0, 1]) if (k === binArrayAddress(POOL, i)) return Buffer.from(JSON.stringify({ index: i }));
    return null;
  });
  return { w, dec, read };
}
const pos = (o: Partial<VirtualPosition>): VirtualPosition => ({
  id: "v1", pool: POOL, binStep: 100, range: { lower: -2, upper: -1 }, openedAt: 1000, entry: { active: 0, ftr30m: 1 },
  x: 0, y: 100_000_000, moves: 0, lastMoveAt: 1000, lastActive: 0, belowFeeStreak: 0, inRangeSec: 0, lastTickAt: 1000, ...o,
});

describe("FeeMeter", () => {
  it("earns the fee counters of the bins the position sits in, and compounds them at a move", async () => {
    const { w, dec, read } = world();
    for (let b = -4; b <= 4; b++) w.bins.set(b, { x: 0n, y: 100_000_000n, price: Q64, supply: 100_000_000n << 64n, fx: 0n, fy: 0n });
    const m = new FeeMeter(dec);
    const p = pos({});
    await m.sync([p], read, 1000);
    expect(m.final("v1")).toMatchObject({ binFeeLamports: 0, binValueLamports: 100_000_000, binFeePartial: false });
    // swaps add 0.01 lamport per share unit in bin -1 only (the price sat there)
    w.bins.get(-1)!.fy = Q64 / 100n;
    await m.sync([p], read, 1005);
    // 50M of our lamports in bin −1 next to 100M real: 50M × 0.01 × 100/150 = 333,333
    expect(m.final("v1")!.binFeeLamports).toBe(333_333);
    // the book moves the position; the fees go into the new range with the amounts
    const moved = { ...p, range: { lower: -4, upper: -3 }, moves: 1 };
    await m.sync([moved], read, 1010);
    const f = m.final("v1")!;
    expect(f.binFeeLamports).toBe(333_333); // all compounded now, nothing pending
    expect(f.binValueLamports).toBe(100_333_332); // 100,333,333 split over 2 bins: 1 lamport of dust
    expect(m.meters.get("v1")!.lp.bins.has(-1)).toBe(false);
  });

  it("marks a meter started after the position opened (restart) as partial, and forgets closed positions", async () => {
    const { w, dec, read } = world();
    w.bins.set(-1, { x: 0n, y: 1n, price: Q64, supply: 1n << 64n, fx: 0n, fy: 0n });
    const m = new FeeMeter(dec);
    await m.sync([pos({ openedAt: 500 })], read, 1000);
    expect(m.final("v1")!.binFeePartial).toBe(true);
    await m.sync([], read, 1005);
    expect(m.final("v1")).toBeNull();
  });
});
