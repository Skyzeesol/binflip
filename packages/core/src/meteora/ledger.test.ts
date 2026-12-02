import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeMeteoraTx } from "./decode.js";
import { ledgerOfTx } from "./ledger.js";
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
