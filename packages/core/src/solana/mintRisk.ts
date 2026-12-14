import { PublicKey, type Connection } from "@solana/web3.js";

/**
 * Token risk read straight from the mint account (Met Flipper's "token warnings"):
 * freeze authority, and the Token-2022 extensions that can hurt an LP position:
 * transfer fee (every move is taxed: flips, closes, swaps), permanent delegate (someone can move or burn our
 * tokens), active transfer hook, default-frozen accounts, non-transferable, paused, confidential mint/burn.
 * Unknown extensions are treated as blocking: an unreadable check is not an approval.
 */
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export interface MintRisk {
  program: "spl" | "token2022" | "unknown";
  freezeAuthority: boolean;
  /** Current transfer fee in bps (the newer schedule), 0 = none. */
  transferFeeBps: number;
  permanentDelegate: boolean;
  transferHook: boolean;
  defaultFrozen: boolean;
  nonTransferable: boolean;
  paused: boolean;
  confidentialMintBurn: boolean;
  /** Extension type ids we don't know. */
  unknownExtensions: number[];
}

/** Why an open must not go ahead (Turkish, for notifications); empty = fine. Transfer tax may be allowed by the user. */
export function mintBlockers(r: MintRisk, opts: { allowTransferTax?: boolean } = {}): string[] {
  const out: string[] = [];
  if (r.program === "unknown") out.push("token programı tanınmıyor");
  if (r.transferFeeBps > 0 && !opts.allowTransferTax) out.push(`transfer vergisi %${(r.transferFeeBps / 100).toFixed(2)} (her flip ve kapanışta kesilir)`);
  if (r.permanentDelegate) out.push("permanent delegate (bir yetkili token'ı imzasız taşıyabilir/yakabilir)");
  if (r.transferHook) out.push("aktif transfer hook");
  if (r.defaultFrozen) out.push("hesaplar varsayılan olarak donuk");
  if (r.nonTransferable) out.push("transfer edilemez token");
  if (r.paused) out.push("token transferleri durdurulmuş");
  if (r.confidentialMintBurn) out.push("gizli mint/burn");
  if (r.unknownExtensions.length) out.push(`bilinmeyen Token-2022 uzantısı (${r.unknownExtensions.join(", ")})`);
  return out;
}

/** Warnings that don't block (shown in the panel, sent with the open notification). */
export function mintWarnings(r: MintRisk): string[] {
  return r.freezeAuthority ? ["freeze authority açık (yetkili hesapları dondurabilir; kapanışı bile engelleyebilir)"] : [];
}

// Token-2022 extension type ids (spl-token-2022 ExtensionType).
const EXT = {
  TransferFeeConfig: 1,
  MintCloseAuthority: 3,
  ConfidentialTransferMint: 4,
  DefaultAccountState: 6,
  NonTransferable: 9,
  InterestBearingConfig: 10,
  PermanentDelegate: 12,
  TransferHook: 14,
  ConfidentialTransferFeeConfig: 16,
  MetadataPointer: 18,
  TokenMetadata: 19,
  GroupPointer: 20,
  TokenGroup: 21,
  GroupMemberPointer: 22,
  TokenGroupMember: 23,
  ConfidentialMintBurn: 24,
  ScaledUiAmount: 25,
  Pausable: 26,
} as const;
/** Extensions that change nothing for us (display / metadata / close authority / confidential transfers off by default). */
const HARMLESS = new Set<number>([
  EXT.MintCloseAuthority,
  EXT.ConfidentialTransferMint,
  EXT.InterestBearingConfig,
  EXT.ConfidentialTransferFeeConfig,
  EXT.MetadataPointer,
  EXT.TokenMetadata,
  EXT.GroupPointer,
  EXT.TokenGroup,
  EXT.GroupMemberPointer,
  EXT.TokenGroupMember,
  EXT.ScaledUiAmount,
]);

const MINT_LEN = 82;
/** Token-2022 pads mints to the account size, then 1 byte account type, then TLV entries. */
const TLV_START = 165 + 1;

const nonZero = (b: Uint8Array) => b.some((x) => x !== 0);

export function parseMintRisk(data: Uint8Array, owner: string): MintRisk {
  const r: MintRisk = {
    program: owner === TOKEN_PROGRAM ? "spl" : owner === TOKEN_2022_PROGRAM ? "token2022" : "unknown",
    freezeAuthority: false,
    transferFeeBps: 0,
    permanentDelegate: false,
    transferHook: false,
    defaultFrozen: false,
    nonTransferable: false,
    paused: false,
    confidentialMintBurn: false,
    unknownExtensions: [],
  };
  if (data.length < MINT_LEN) {
    r.program = "unknown";
    return r;
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // Mint: mint_authority COption<Pubkey> (36) · supply u64 · decimals u8 · is_initialized · freeze_authority COption<Pubkey>.
  r.freezeAuthority = dv.getUint32(46, true) === 1;
  if (r.program !== "token2022" || data.length <= TLV_START) return r;
  let o = TLV_START;
  while (o + 4 <= data.length) {
    const type = dv.getUint16(o, true);
    const len = dv.getUint16(o + 2, true);
    const v = data.subarray(o + 4, o + 4 + len);
    if (type === 0) break; // uninitialized: end of the TLV area
    switch (type) {
      case EXT.TransferFeeConfig:
        // authority 32 · withdraw authority 32 · withheld u64 · older {epoch u64, max u64, bps u16} · newer {epoch, max, bps}.
        if (len >= 108) {
          const older = new DataView(v.buffer, v.byteOffset, v.byteLength).getUint16(88, true);
          const newer = new DataView(v.buffer, v.byteOffset, v.byteLength).getUint16(106, true);
          r.transferFeeBps = Math.max(older, newer);
        }
        break;
      case EXT.PermanentDelegate:
        r.permanentDelegate = nonZero(v.subarray(0, 32));
        break;
      case EXT.TransferHook:
        // authority 32 · program_id 32 (zero = no hook).
        r.transferHook = nonZero(v.subarray(32, 64));
        break;
      case EXT.DefaultAccountState:
        r.defaultFrozen = v[0] === 2;
        break;
      case EXT.NonTransferable:
        r.nonTransferable = true;
        break;
      case EXT.Pausable:
        r.paused = v[32] === 1;
        break;
      case EXT.ConfidentialMintBurn:
        r.confidentialMintBurn = true;
        break;
      default:
        if (!HARMLESS.has(type)) r.unknownExtensions.push(type);
    }
    o += 4 + len;
  }
  return r;
}

export async function mintRisk(connection: Connection, mint: string): Promise<MintRisk> {
  const acc = await connection.getAccountInfo(new PublicKey(mint), "confirmed");
  if (!acc) throw new Error(`mint ${mint} bulunamadı`);
  return parseMintRisk(acc.data, acc.owner.toBase58());
}
