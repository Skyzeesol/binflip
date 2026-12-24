import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeMeteoraTx } from "./decode.js";
import { ledgerInvested, ledgerOfTx, stepCapital } from "./ledger.js";
import { binPrice } from "../strategy/bins.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../test/fixtures/tx");
const load = (prefix: string) => JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.startsWith(prefix))!), "utf8"));

describe("position ledger from program events", () => {
  it("close tx: removal valued at its active bin, claim_fee2 counted once (ClaimFee + ClaimFee2 are the same claim)", () => {
    const pos = "6VVBRG94JazmytBk2p3yG9BvZSTCDB7JPWoMvLufT7wT";
    const d = decodeMeteoraTx(load("dlmm-2oxGTs22bM"));
    const ev = d.find((e) => e.kind === "event" && e.name === "RemoveLiquidity")!;
    const bin = (ev as { data: { active_bin_id: number } }).data.active_bin_id;
    const t = ledgerOfTx(d, pos, { binStep: 100, solSide: "y" }, 0);
    const p = binPrice(bin, 100);
    expect(t.in).toBe(0);
    expect(t.out).toBeCloseTo(22493334999 + 39183430 * p, 0);
    expect(t.fee).toBeCloseTo(9517390 + 59369913 * p, 0);
  });
  it("other positions' events are ignored", () => {
    const t = ledgerOfTx(decodeMeteoraTx(load("dlmm-2oxGTs22bM")), "someone-else", { binStep: 100, solSide: "y" }, 0);
    expect(t).toEqual({ in: 0, out: 0, fee: 0 });
  });
  it("rebalance: added = in, withdrawn = out", () => {
    const d = decodeMeteoraTx(load("dlmm-2JLH3PoCgr"));
    const r = d.find((e) => e.kind === "event" && e.name === "Rebalancing") as { data: Record<string, unknown> };
    const t = ledgerOfTx(d, r.data.position as string, { binStep: 100, solSide: "y" }, 0);
    expect(t.in).toBeGreaterThan(0);
    expect(t.in).toBeCloseTo(Number(r.data.y_added_amount) + Number(r.data.x_added_amount) * binPrice(r.data.active_bin_id as number, 100), 0);
  });
});

describe("peak capital (flips re-add the same money)", () => {
  it("a 0.5 SOL position flipped many times is 0.5 SOL invested, not Σ in", () => {
    let c = { net: 0, peak: 0 };
    let sumIn = 0;
    const step = (t: { in: number; out: number; fee: number }) => {
      c = stepCapital(c, t);
      sumIn += t.in;
    };
    step({ in: 0.5e9, out: 0, fee: 0 }); // open
    for (let i = 0; i < 40; i++) {
      step({ in: 0, out: 0.08e9, fee: 0 }); // flip: remove token bins
      step({ in: 0.08e9, out: 0, fee: 0 }); // flip: add them back above price
    }
    step({ in: 0, out: 0, fee: 0.01e9 }); // claim
    step({ in: 0.01e9, out: 0, fee: 0 }); // compound: same fee back in
    expect(sumIn / 1e9).toBeCloseTo(3.71, 2);
    expect(c.peak / 1e9).toBeCloseTo(0.5, 6);
    expect(ledgerInvested({ in: sumIn, peak: c.peak }) / 1e9).toBeCloseTo(0.5, 6);
  });
  it("a real top-up raises it; old ledgers without peak fall back to Σ in", () => {
    let c = stepCapital({ net: 0, peak: 0 }, { in: 1e9, out: 0, fee: 0 });
    c = stepCapital(c, { in: 0.5e9, out: 0, fee: 0 });
    expect(c.peak).toBe(1.5e9);
    expect(ledgerInvested({ in: 2e9 })).toBe(2e9);
  });
});
