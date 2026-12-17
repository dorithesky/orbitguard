// ScVal encoders for the values OrbitGuard's contract takes and returns.
// Kept explicit (instead of relying on magic type maps) so the wire format is
// readable and easy to extend.
import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';

export const address = (a) => new Address(a).toScVal();
export const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
export const u64 = (v) => nativeToScVal(BigInt(v), { type: 'u64' });
export const u32 = (v) => nativeToScVal(Number(v), { type: 'u32' });
export const bool = (v) => nativeToScVal(!!v, { type: 'bool' });
export const string = (v) => nativeToScVal(String(v), { type: 'string' });
export const addressVec = (list) => xdr.ScVal.scvVec(list.map((a) => address(a)));

/** SEP-40 `Asset::Other(Symbol)` — the selector Reflector's CEX/DEX feed uses. */
export const oracleAssetOther = (symbol) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(symbol)]);

/**
 * `Policy` struct as a sorted scvMap (Soroban structs are name-keyed maps).
 * Monetary fields are micro-USD (1 USD = 1_000_000).
 */
export function policy(p) {
  const fields = {
    daily_cap: i128(p.dailyCapUsd ?? p.daily_cap),
    expiry: u64(p.expiry ?? 0),
    max_price_age: u64(p.maxPriceAge ?? p.max_price_age ?? 900),
    merchants: addressVec(p.merchants),
    paused: bool(p.paused),
    per_tx_cap: i128(p.perTxCapUsd ?? p.per_tx_cap),
    soft_ratio_bp: u32(p.softRatioBp ?? p.soft_ratio_bp ?? 8000),
    velocity_max: u32(p.velocityMax ?? p.velocity_max ?? 3),
  };
  const entries = Object.keys(fields)
    .sort()
    .map(
      (k) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(k),
          val: fields[k],
        })
    );
  return xdr.ScVal.scvMap(entries);
}

/** Minimal `address` → `StrKey` conversion for results. */
export const toAddressString = (scv) => Address.fromScVal(scv).toString();
