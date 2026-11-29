import { describe, expect, it } from "vitest";
import { ScoutBook, SCOUT_LOT_LAMPORTS, type ScoutEvent } from "../src/scoutBook.js";
import { WSOL, type UniversePool } from "../src/scout.js";

const pool = (o: Partial<UniversePool> = {}): UniversePool => ({ a: "POOL", n: "T-SOL", y: WSOL, bs: 100, tvl: 50_000, ftr: { "30m": 0.02 }, v: { "30m": 10_000 }, ...o });

describe("scout virtual positions", () => {
  it("opens SOL-side below the price, converts to token when the price falls through, and moves with the engine", () => {
    const ev: ScoutEvent[] = [];
    const b = new ScoutBook((e) => ev.push(e));
    const p = b.openAt(pool(), 0, 1000, { rank: 1 });
    expect(p.range).toMatchObject({ lower: -1, upper: -1, side: "sol" });
    b.onTick("POOL", -3, 1010); // fell 3 bins: through our bin → token, then a move (2+ bins away)
    expect(p.y).toBe(0);
    expect(p.x).toBeCloseTo(SCOUT_LOT_LAMPORTS / Math.pow(1.01, -1), -2);
    expect(ev.map((e) => e.kind)).toEqual(["open", "move"]);
    expect(p.range.side).toBe("token");
    b.onTick("POOL", 0, 1020); // back up through the token bin → SOL
    expect(p.x).toBe(0);
    expect(p.y).toBeGreaterThan(0);
  });

  it("exits when the pool's fee/TVL stays below half of the entry value for two snapshots", () => {
    const ev: ScoutEvent[] = [];
    const b = new ScoutBook((e) => ev.push(e));
    b.openAt(pool(), 0, 0, {});
    b.onUniverse(new Map([["POOL", pool({ ftr: { "30m": 0.005 } })]]), 120);
    expect(b.open.size).toBe(1);
    b.onUniverse(new Map([["POOL", pool({ ftr: { "30m": 0.004 } })]]), 240);
    expect(b.open.size).toBe(0);
    const exit = ev.find((e) => e.kind === "exit") as Extract<ScoutEvent, { kind: "exit" }>;
    expect(exit.reason).toBe("fee_rate_drop");
    expect(exit.valueLamports).toBe(SCOUT_LOT_LAMPORTS);
    expect(b.lastExitMs.get("POOL")).toBe(240_000);
  });

  it("a recovery between snapshots resets the streak", () => {
    const b = new ScoutBook(() => {});
    b.openAt(pool(), 0, 0, {});
    b.onUniverse(new Map([["POOL", pool({ ftr: { "30m": 0.005 } })]]), 120);
    b.onUniverse(new Map([["POOL", pool({ ftr: { "30m": 0.03 } })]]), 240);
    b.onUniverse(new Map([["POOL", pool({ ftr: { "30m": 0.005 } })]]), 360);
    expect(b.open.size).toBe(1);
  });
});

describe("scout book survives a restart", () => {
  it("restores open positions and exit cooldowns; the gap is reported as downtime, not in-range time", () => {
    const a = new ScoutBook(() => {});
    a.openAt(pool(), 0, 1000, { rank: 1 });
    a.onTick("POOL", -1, 1060); // in range for 60 s
    a.lastExitMs.set("OTHER", 900_000);
    const snap = JSON.parse(JSON.stringify(a.snapshot(1100)));

    const ev: ScoutEvent[] = [];
    const b = new ScoutBook((e) => ev.push(e));
    b.restore(snap, 1700); // down for 600 s
    expect(b.pools()).toEqual(["POOL"]);
    expect(b.lastExitMs.get("OTHER")).toBe(900_000);
    expect(ev).toEqual([{ kind: "resume", t: 1700, id: expect.stringMatching(/^v1-/), pool: "POOL", gapSec: 600, downtimeSec: 600 }]);
    b.onTick("POOL", -1, 1710);
    expect(b.open.get("POOL")!.inRangeSec).toBe(70); // 60 before + 10 after, not the 600 s gap
    // new ids do not collide with restored ones
    b.openAt(pool({ a: "P2" }), 0, 1720, {});
    expect(b.open.get("P2")!.id.startsWith("v2-")).toBe(true);
    b.exit(b.open.get("POOL")!, 1800, "max_hold");
    expect((ev.at(-1) as Extract<ScoutEvent, { kind: "exit" }>).downtimeSec).toBe(600);
  });
});
