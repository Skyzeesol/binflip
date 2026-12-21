"""Meteora DLMM decoding helpers (stdlib only), driven by the public Anchor IDL in ref/dlmm_idl.json.

- b58decode(): base58 -> bytes (instruction data in jsonParsed txs is base58)
- decode_ix(ix): DLMM instruction -> (name, args dict, accounts dict) or None
- decode_event(ix): DLMM self-CPI event -> (name, fields dict) or None
"""
import json
import os
import struct

PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"
EVENT_IX_TAG = bytes([0xE4, 0x45, 0xA5, 0x2E, 0x51, 0xCB, 0x9A, 0x1D])  # sha256("anchor:event")[:8]
IDL_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ref", "dlmm_idl.json")

_B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
_B58_IDX = {c: i for i, c in enumerate(_B58)}


def b58decode(s):
    n = 0
    for c in s:
        n = n * 58 + _B58_IDX[c]
    body = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    pad = len(s) - len(s.lstrip("1"))
    return b"\x00" * pad + body


def b58encode(b):
    n = int.from_bytes(b, "big")
    out = ""
    while n:
        n, r = divmod(n, 58)
        out = _B58[r] + out
    pad = len(b) - len(b.lstrip(b"\x00"))
    return "1" * pad + out


class _Reader:
    def __init__(self, data, types):
        self.d, self.p, self.types = data, 0, types

    def take(self, n):
        if self.p + n > len(self.d):
            raise ValueError("short data")
        b = self.d[self.p:self.p + n]
        self.p += n
        return b

    _FMT = {"u8": "<B", "i8": "<b", "u16": "<H", "i16": "<h", "u32": "<I", "i32": "<i",
            "u64": "<Q", "i64": "<q", "f32": "<f", "f64": "<d"}

    def read(self, t):
        if isinstance(t, str):
            if t in self._FMT:
                f = self._FMT[t]
                return struct.unpack(f, self.take(struct.calcsize(f)))[0]
            if t == "bool":
                return self.take(1)[0] != 0
            if t in ("u128", "i128"):
                return int.from_bytes(self.take(16), "little", signed=(t == "i128"))
            if t == "pubkey":
                return b58encode(self.take(32))
            if t == "string":
                n = self.read("u32")
                return self.take(n).decode("utf-8", "replace")
            if t == "bytes":
                return self.take(self.read("u32")).hex()
            raise ValueError("unknown type " + t)
        if "array" in t:
            et, n = t["array"]
            if et == "u8":
                return self.take(n).hex()
            return [self.read(et) for _ in range(n)]
        if "vec" in t:
            return [self.read(t["vec"]) for _ in range(self.read("u32"))]
        if "option" in t:
            return self.read(t["option"]) if self.take(1)[0] else None
        if "defined" in t:
            name = t["defined"]["name"] if isinstance(t["defined"], dict) else t["defined"]
            td = self.types[name]["type"]
            if td["kind"] == "struct":
                return {f["name"]: self.read(f["type"]) for f in td.get("fields", [])}
            if td["kind"] == "enum":
                v = td["variants"][self.read("u8")]
                if v.get("fields"):
                    return {v["name"]: [self.read(f["type"] if isinstance(f, dict) else f)
                                        for f in v["fields"]]}
                return v["name"]
        raise ValueError("unsupported type %r" % (t,))


_idl = json.load(open(IDL_PATH))
_types = {t["name"]: t for t in _idl["types"]}
_ix_by_disc = {bytes(i["discriminator"]): i for i in _idl["instructions"]}
_ev_by_disc = {bytes(e["discriminator"]): e for e in _idl["events"]}


def _accounts(spec, keys):
    out = {}
    flat = []
    for a in spec:  # nested account groups are flattened
        flat.extend(a.get("accounts", [a]))
    for a, k in zip(flat, keys):
        out[a["name"]] = k
    return out


def decode_ix(ix):
    """Top-level or inner DLMM instruction (not an event). Returns (name, args, accounts) or None."""
    if ix.get("programId") != PROGRAM or "data" not in ix:
        return None
    data = b58decode(ix["data"])
    if data[:8] == EVENT_IX_TAG:
        return None
    spec = _ix_by_disc.get(data[:8])
    if not spec:
        return ("unknown", {"disc": data[:8].hex()}, {})
    r = _Reader(data[8:], _types)
    try:
        args = {a["name"]: r.read(a["type"]) for a in spec["args"]}
    except (ValueError, IndexError, struct.error) as e:
        args = {"_decode_error": str(e)}
    return (spec["name"], args, _accounts(spec["accounts"], ix.get("accounts", [])))


def decode_event(ix):
    """DLMM self-CPI event. Returns (name, fields) or None."""
    if ix.get("programId") != PROGRAM or "data" not in ix:
        return None
    data = b58decode(ix["data"])
    if data[:8] != EVENT_IX_TAG:
        return None
    spec = _ev_by_disc.get(data[8:16])
    if not spec:
        return ("unknown", {"disc": data[8:16].hex()})
    r = _Reader(data[16:], _types)
    try:
        return (spec["name"], r.read({"defined": {"name": spec["name"]}}))
    except (ValueError, IndexError, struct.error) as e:
        return (spec["name"], {"_decode_error": str(e)})
