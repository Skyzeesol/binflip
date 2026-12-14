import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mintBlockers, mintWarnings, parseMintRisk, TOKEN_2022_PROGRAM } from "./mintRisk.js";

const fixture = (mint: string) => {
  const v = JSON.parse(readFileSync(new URL(`../../test/fixtures/mint/${mint}.json`, import.meta.url), "utf8")).result.value;
  return { data: Buffer.from(v.data[0], "base64"), owner: v.owner as string };
};

/** A Token-2022 mint with the given TLV entries (type, data). */
function mint2022(exts: Array<[number, Uint8Array]>, freeze = false): Uint8Array {
  const body = exts.flatMap(([t, d]) => [t & 0xff, t >> 8, d.length & 0xff, d.length >> 8, ...d]);
  const out = new Uint8Array(166 + body.length);
  out[45] = 1;
  if (freeze) out[46] = 1;
  out[165] = 1; // account type: mint
  out.set(body, 166);
  return out;
}

describe("mint risk (mainnet accounts)", () => {
  it("USDC: classic SPL with a freeze authority → warning, no blocker", () => {
    const { data, owner } = fixture("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    const r = parseMintRisk(data, owner);
    expect(r).toMatchObject({ program: "spl", freezeAuthority: true, transferFeeBps: 0, permanentDelegate: false });
    expect(mintBlockers(r)).toEqual([]);
    expect(mintWarnings(r)).toHaveLength(1);
  });

  it("PYUSD: Token-2022 with a permanent delegate (blocked), 0% transfer fee", () => {
    const { data, owner } = fixture("2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo");
    const r = parseMintRisk(data, owner);
    expect(r.program).toBe("token2022");
    expect(r.permanentDelegate).toBe(true);
    expect(r.transferFeeBps).toBe(0);
    expect(r.unknownExtensions).toEqual([]);
    expect(mintBlockers(r).join(" ")).toContain("permanent delegate");
  });
});

describe("mint risk (built accounts)", () => {
  it("a transfer tax blocks unless allowed", () => {
    const fee = new Uint8Array(108);
    new DataView(fee.buffer).setUint16(106, 300, true);
    const r = parseMintRisk(mint2022([[1, fee]]), TOKEN_2022_PROGRAM);
    expect(r.transferFeeBps).toBe(300);
    expect(mintBlockers(r)).toHaveLength(1);
    expect(mintBlockers(r, { allowTransferTax: true })).toEqual([]);
  });

  it("hook, default frozen, paused, non-transferable and unknown extensions block; metadata does not", () => {
    const hook = new Uint8Array(64);
    hook[40] = 7;
    const paused = new Uint8Array(33);
    paused[32] = 1;
    const r = parseMintRisk(mint2022([[14, hook], [6, new Uint8Array([2])], [26, paused], [9, new Uint8Array()], [99, new Uint8Array(4)], [18, new Uint8Array(64)]]), TOKEN_2022_PROGRAM);
    expect(r).toMatchObject({ transferHook: true, defaultFrozen: true, paused: true, nonTransferable: true, unknownExtensions: [99] });
    expect(mintBlockers(r)).toHaveLength(5);
    const empty = parseMintRisk(mint2022([[14, new Uint8Array(64)], [18, new Uint8Array(64)]]), TOKEN_2022_PROGRAM);
    expect(mintBlockers(empty)).toEqual([]);
  });

  it("an account of another program is not a token we understand", () => {
    expect(mintBlockers(parseMintRisk(new Uint8Array(82), "11111111111111111111111111111111"))).toHaveLength(1);
  });
});
