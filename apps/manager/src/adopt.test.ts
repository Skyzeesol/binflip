import { describe, expect, it } from "vitest";
import { AdoptionGate, creationSignature } from "./adopt.js";

describe("AdoptionGate", () => {
  it("adopts only after two sightings at least 2 min apart", () => {
    const g = new AdoptionGate();
    expect(g.seen(["A"], 0)).toEqual([]);
    expect(g.seen(["A"], 60_000)).toEqual([]);
    expect(g.seen(["A"], 120_000)).toEqual(["A"]);
  });
  it("restarts the clock when a position disappears from the unknown list (our row got written)", () => {
    const g = new AdoptionGate();
    g.seen(["A"], 0);
    g.seen([], 60_000);
    expect(g.seen(["A"], 180_000)).toEqual([]);
    expect(g.seen(["A"], 300_000)).toEqual(["A"]);
  });
  it("is not blocked by other activity in the wallet", () => {
    const g = new AdoptionGate();
    g.seen(["A", "B"], 0);
    expect(g.seen(["A", "B", "C"], 150_000).sort()).toEqual(["A", "B"]);
  });
});

describe("creationSignature", () => {
  it("returns the oldest signature", async () => {
    expect(await creationSignature(async () => [{ signature: "new" }, { signature: "old" }])).toBe("old");
  });
  it("pages back through long histories", async () => {
    const full = Array.from({ length: 1000 }, (_, i) => ({ signature: `s${i}` }));
    const sig = await creationSignature(async (before) => (before ? [{ signature: "x" }, { signature: "first" }] : full));
    expect(sig).toBe("first");
  });
  it("gives up (null) on very long histories instead of guessing", async () => {
    const full = Array.from({ length: 1000 }, (_, i) => ({ signature: `s${i}` }));
    expect(await creationSignature(async () => full, 2)).toBeNull();
  });
});
