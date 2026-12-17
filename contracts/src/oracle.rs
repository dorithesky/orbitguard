//! Minimal SEP-40 / Reflector price-oracle interface.
//!
//! Only the pieces OrbitGuard needs are declared. The XDR shape matches
//! Reflector's published interface (`Asset` enum + `PriceData` struct), so the
//! generated client can call any SEP-40 oracle contract directly.

use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    /// Price of a Stellar asset (identified by its SAC address).
    Stellar(Address),
    /// Price of an external symbol, e.g. `Other("XLM")` on the CEX/DEX feed.
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    /// Price scaled by `10^decimals()` (14 decimals on Reflector feeds).
    pub price: i128,
    /// Ledger timestamp of the quote (unix seconds).
    pub timestamp: u64,
}

/// Generated `OracleClient` — `lastprice` plus `decimals` for sanity checks.
#[contractclient(name = "OracleClient")]
pub trait Oracle {
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn decimals(env: Env) -> u32;
}
