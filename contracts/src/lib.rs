#![no_std]
#![allow(clippy::too_many_arguments)]

//! OrbitGuard — on-chain spend policy for AI agent wallets on Stellar.
//!
//! A treasury owner funds a vault contract and hands an agent key the right to
//! pay allow-listed merchants. Every payment is converted to USD with a SEP-40
//! oracle (Reflector) and checked on-chain against:
//!
//! * per-transaction cap,
//! * rolling 24-hour budget (not a midnight reset),
//! * per-merchant hourly velocity,
//! * merchant allow-list, expiry and a pause switch,
//! * a *graduated approval* band: payments that would cross the soft line are
//!   rejected unless the owner co-signs them (`pay_escalated`).
//!
//! Caps are denominated in USD, settlement stays in XLM: if the oracle quote is
//! older than `max_price_age` every payment fails closed instead of trusting a
//! stale price.

pub mod oracle;
#[cfg(test)]
mod test;

use oracle::{Asset as OracleAsset, OracleClient};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
    String, Symbol, Vec,
};

/// Rolling budget window enforced by the contract.
const DAY_SECS: u64 = 86_400;
/// Velocity window per merchant.
const HOUR_SECS: u64 = 3_600;
const BPS: i128 = 10_000;
/// stroops (1e7 XLM) * price (1e14 USD) / 1e15 = micro-USD.
const STROOP_PRICE_TO_MICRO_USD: i128 = 1_000_000_000_000_000;
/// Receipts kept on-chain: enough to cover a 24h window under sane velocity caps.
const RECENT_LIMIT: u32 = 32;
/// Storage TTL (ledgers, ~5s each): keep entries alive for 30 testnet days.
const TTL_MIN: u32 = 17_280;
const TTL_MAX: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    Unauthorized = 3,
    Paused = 4,
    PolicyExpired = 5,
    MerchantNotAllowed = 6,
    AmountNotPositive = 7,
    OverPerTxCap = 8,
    OverDailyCap = 9,
    NeedsOwnerApproval = 10,
    VelocityLimit = 11,
    StaleOracle = 12,
    NoPrice = 13,
    InsufficientVaultBalance = 14,
    BadPolicy = 15,
}

/// Spend policy. Monetary values are **micro-USD** (1 USD = 1_000_000).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub per_tx_cap: i128,
    pub daily_cap: i128,
    /// Soft line in basis points of `daily_cap` (8000 = 80%).
    pub soft_ratio_bp: u32,
    /// Max payments to the same merchant inside one hour.
    pub velocity_max: u32,
    /// Oracle quote older than this is rejected (seconds).
    pub max_price_age: u64,
    /// 0 = never expires.
    pub expiry: u64,
    pub paused: bool,
    pub merchants: Vec<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub id: u64,
    pub agent: Address,
    pub merchant: Address,
    /// Settled amount in token stroops.
    pub amount: i128,
    /// USD value at the oracle price that was used, in micro-USD.
    pub usd: i128,
    pub memo: String,
    pub timestamp: u64,
    pub escalated: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Snapshot {
    pub owner: Address,
    pub agent: Option<Address>,
    pub token: Address,
    pub oracle: Address,
    pub policy: Policy,
    pub receipt_count: u64,
    pub spent_total: i128,
    pub spent_24h: i128,
    pub vault_balance: i128,
    pub price: i128,
    pub price_timestamp: u64,
    pub oracle_ok: bool,
    pub now: u64,
}

/// Dry-run verdict for a hypothetical payment (used by the dashboard).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Preview {
    /// 0 = allowed, 10 = needs owner approval, otherwise an `Error` code.
    pub verdict: u32,
    pub usd: i128,
    pub spent_24h: i128,
    pub projected: i128,
    pub soft_cap: i128,
    pub price_timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Owner,
    Token,
    Oracle,
    Agent,
    Policy,
    ReceiptCount,
    SpentTotal,
    Recent,
}

/// Emitted for every settled payment. `merchant` is a topic so indexers can
/// follow one merchant's spend without scanning bodies.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentSettled {
    #[topic]
    pub merchant: Address,
    pub receipt_id: u64,
    pub agent: Address,
    pub amount: i128,
    pub usd: i128,
    pub memo: String,
    pub escalated: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultMoved {
    #[topic]
    pub kind: Symbol,
    #[topic]
    pub account: Address,
    pub amount: i128,
    pub balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminChanged {
    #[topic]
    pub action: Symbol,
    #[topic]
    pub owner: Address,
}

#[contract]
pub struct OrbitGuard;

#[contractimpl]
impl OrbitGuard {
    /// One-time setup. The caller becomes the treasury owner.
    pub fn initialize(env: Env, owner: Address, token: Address, oracle: Address) -> Result<(), Error> {
        owner.require_auth();
        if env.storage().instance().has(&DataKey::Owner) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Owner, &owner);
        env.storage().instance().set(&DataKey::Token, &token);
        env.storage().instance().set(&DataKey::Oracle, &oracle);
        env.storage().instance().set(&DataKey::ReceiptCount, &0u64);
        env.storage().instance().set(&DataKey::SpentTotal, &0i128);
        env.storage().persistent().set(&DataKey::Recent, &Vec::<Receipt>::new(&env));
        bump_instance(&env);
        bump(&env, &DataKey::Recent);
        Ok(())
    }

    // ---------------------------------------------------------------- admin

    /// Set (or rotate) the agent key allowed to spend from the vault.
    pub fn set_agent(env: Env, owner: Address, agent: Address) -> Result<(), Error> {
        require_owner(&env, &owner)?;
        env.storage().instance().set(&DataKey::Agent, &agent);
        bump_instance(&env);
        AdminChanged { action: Symbol::new(&env, "set_agent"), owner }.publish(&env);
        Ok(())
    }

    /// Revoke the agent key: payments stop immediately.
    pub fn clear_agent(env: Env, owner: Address) -> Result<(), Error> {
        require_owner(&env, &owner)?;
        env.storage().instance().remove(&DataKey::Agent);
        bump_instance(&env);
        AdminChanged { action: Symbol::new(&env, "clear_agent"), owner }.publish(&env);
        Ok(())
    }

    /// Replace the spend policy (caps in micro-USD).
    pub fn set_policy(env: Env, owner: Address, policy: Policy) -> Result<(), Error> {
        require_owner(&env, &owner)?;
        validate_policy(&env, &policy)?;
        env.storage().instance().set(&DataKey::Policy, &policy);
        bump_instance(&env);
        AdminChanged { action: Symbol::new(&env, "set_policy"), owner }.publish(&env);
        Ok(())
    }

    /// Point the policy at another SEP-40 oracle (e.g. switch feeds).
    pub fn set_oracle(env: Env, owner: Address, oracle: Address) -> Result<(), Error> {
        require_owner(&env, &owner)?;
        env.storage().instance().set(&DataKey::Oracle, &oracle);
        bump_instance(&env);
        AdminChanged { action: Symbol::new(&env, "set_oracle"), owner }.publish(&env);
        Ok(())
    }

    /// Fund the vault. Only the owner may deposit.
    pub fn deposit(env: Env, from: Address, amount: i128) -> Result<i128, Error> {
        require_owner(&env, &from)?;
        if amount <= 0 {
            return Err(Error::AmountNotPositive);
        }
        let token_addr = token_addr(&env)?;
        let vault = env.current_contract_address();
        token::Client::new(&env, &token_addr).transfer(&from, &vault, &amount);
        let balance = token::Client::new(&env, &token_addr).balance(&vault);
        VaultMoved { kind: Symbol::new(&env, "deposit"), account: from, amount, balance }.publish(&env);
        Ok(balance)
    }

    /// Move funds back out of the vault. Owner only.
    pub fn withdraw(env: Env, owner: Address, to: Address, amount: i128) -> Result<i128, Error> {
        require_owner(&env, &owner)?;
        if amount <= 0 {
            return Err(Error::AmountNotPositive);
        }
        let token_addr = token_addr(&env)?;
        let vault = env.current_contract_address();
        let client = token::Client::new(&env, &token_addr);
        if client.balance(&vault) < amount {
            return Err(Error::InsufficientVaultBalance);
        }
        client.transfer(&vault, &to, &amount);
        let balance = client.balance(&vault);
        VaultMoved { kind: Symbol::new(&env, "withdraw"), account: owner, amount, balance }.publish(&env);
        Ok(balance)
    }

    // --------------------------------------------------------------- agent

    /// Agent payment inside the automatic band.
    /// Returns the receipt id, or the policy error that blocked it.
    pub fn pay(
        env: Env,
        agent: Address,
        merchant: Address,
        amount: i128,
        memo: String,
    ) -> Result<u64, Error> {
        require_agent(&env, &agent)?;
        charge(&env, &agent, &merchant, amount, memo, false)
    }

    /// Agent payment in the escalated band: the owner co-signs the same call.
    pub fn pay_escalated(
        env: Env,
        agent: Address,
        owner: Address,
        merchant: Address,
        amount: i128,
        memo: String,
    ) -> Result<u64, Error> {
        require_agent(&env, &agent)?;
        require_owner(&env, &owner)?;
        charge(&env, &agent, &merchant, amount, memo, true)
    }

    // ---------------------------------------------------------------- views

    pub fn snapshot(env: Env) -> Result<Snapshot, Error> {
        let owner = instance_addr(&env, DataKey::Owner)?;
        let token_addr = token_addr(&env)?;
        let oracle_addr = instance_addr(&env, DataKey::Oracle)?;
        let policy = read_policy(&env)?;
        let now = env.ledger().timestamp();
        let (spent_24h, _) = window_spend(&env, now);
        let price = quote(&env, &oracle_addr, u64::MAX);
        let (price_value, price_timestamp, oracle_ok) = match price {
            Some(q) => (q.price, q.timestamp, true),
            None => (0, 0, false),
        };
        Ok(Snapshot {
            owner,
            agent: env.storage().instance().get(&DataKey::Agent),
            token: token_addr.clone(),
            oracle: oracle_addr,
            policy,
            receipt_count: env.storage().instance().get(&DataKey::ReceiptCount).unwrap_or(0),
            spent_total: env.storage().instance().get(&DataKey::SpentTotal).unwrap_or(0),
            spent_24h,
            vault_balance: token::Client::new(&env, &token_addr)
                .balance(&env.current_contract_address()),
            price: price_value,
            price_timestamp,
            oracle_ok,
            now,
        })
    }

    pub fn policy(env: Env) -> Result<Policy, Error> {
        read_policy(&env)
    }

    pub fn agent(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Agent)
    }

    pub fn receipt_count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::ReceiptCount).unwrap_or(0)
    }

    /// Receipts inside (or near) the rolling window, oldest first.
    pub fn recent_receipts(env: Env) -> Vec<Receipt> {
        env.storage()
            .persistent()
            .get(&DataKey::Recent)
            .unwrap_or(Vec::new(&env))
    }

    /// Read-only dry run: what would happen to this payment right now.
    pub fn preview(env: Env, merchant: Address, amount: i128) -> Result<Preview, Error> {
        let policy = read_policy(&env)?;
        let now = env.ledger().timestamp();
        let (spent_24h, _) = window_spend(&env, now);
        let soft_cap = policy.daily_cap * (policy.soft_ratio_bp as i128) / BPS;
        let oracle_addr = instance_addr(&env, DataKey::Oracle)?;
        let quote_now = quote(&env, &oracle_addr, u64::MAX);
        let price = quote_now.as_ref().map(|q| q.price).unwrap_or(0);
        let price_timestamp = quote_now.as_ref().map(|q| q.timestamp).unwrap_or(0);
        let usd = if price > 0 { amount * price / STROOP_PRICE_TO_MICRO_USD } else { 0 };
        let projected = spent_24h + usd;

        let verdict = match check(&env, &policy, &merchant, amount, false, now) {
            Ok((_usd, _)) => 0,
            Err(Error::NeedsOwnerApproval) => 10,
            Err(Error::InsufficientVaultBalance) => 0,
            Err(e) => e as u32,
        };

        Ok(Preview { verdict, usd, spent_24h, projected, soft_cap, price_timestamp })
    }
}

// ------------------------------------------------------------- internals

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_MIN, TTL_MAX);
}

fn bump(env: &Env, key: &DataKey) {
    env.storage().persistent().extend_ttl(key, TTL_MIN, TTL_MAX);
}

fn instance_addr(env: &Env, key: DataKey) -> Result<Address, Error> {
    env.storage().instance().get(&key).ok_or(Error::NotInitialized)
}

fn token_addr(env: &Env) -> Result<Address, Error> {
    instance_addr(env, DataKey::Token)
}

fn owner_addr(env: &Env) -> Result<Address, Error> {
    instance_addr(env, DataKey::Owner)
}

fn require_owner(env: &Env, caller: &Address) -> Result<(), Error> {
    caller.require_auth();
    if owner_addr(env)? != *caller {
        return Err(Error::Unauthorized);
    }
    Ok(())
}

fn require_agent(env: &Env, caller: &Address) -> Result<(), Error> {
    let agent: Option<Address> = env.storage().instance().get(&DataKey::Agent);
    match agent {
        Some(a) if a == *caller => {
            caller.require_auth();
            Ok(())
        }
        _ => Err(Error::Unauthorized),
    }
}

fn read_policy(env: &Env) -> Result<Policy, Error> {
    env.storage().instance().get(&DataKey::Policy).ok_or(Error::NotInitialized)
}

fn validate_policy(env: &Env, p: &Policy) -> Result<(), Error> {
    let now = env.ledger().timestamp();
    if p.per_tx_cap <= 0 || p.daily_cap <= 0 || p.per_tx_cap > p.daily_cap {
        return Err(Error::BadPolicy);
    }
    if p.soft_ratio_bp == 0 || p.soft_ratio_bp > BPS as u32 {
        return Err(Error::BadPolicy);
    }
    if p.velocity_max == 0 {
        return Err(Error::BadPolicy);
    }
    if p.max_price_age < 60 || p.max_price_age > 3_600 {
        return Err(Error::BadPolicy);
    }
    if p.expiry != 0 && p.expiry <= now {
        return Err(Error::BadPolicy);
    }
    Ok(())
}

/// Read the oracle quote, optionally enforcing staleness (`max_age == u64::MAX`
/// skips the check, used by read-only views).
fn quote(env: &Env, oracle_addr: &Address, max_age: u64) -> Option<oracle::PriceData> {
    let client = OracleClient::new(env, oracle_addr);
    let asset = OracleAsset::Other(Symbol::new(env, "XLM"));
    let data = client.lastprice(&asset)?;
    if data.price <= 0 {
        return None;
    }
    if max_age != u64::MAX {
        let now = env.ledger().timestamp();
        if data.timestamp == 0 || data.timestamp > now || now.saturating_sub(data.timestamp) > max_age {
            return None;
        }
    }
    Some(data)
}

/// Sum of USD spend in the rolling 24h window and per-merchant counts in the
/// last hour, from the on-chain receipt ring buffer.
fn window_spend(env: &Env, now: u64) -> (i128, Vec<Receipt>) {
    let recent: Vec<Receipt> = env
        .storage()
        .persistent()
        .get(&DataKey::Recent)
        .unwrap_or(Vec::new(env));
    let mut spent: i128 = 0;
    for r in recent.iter() {
        if now.saturating_sub(r.timestamp) < DAY_SECS {
            spent += r.usd;
        }
    }
    (spent, recent)
}

fn merchant_count_1h(env: &Env, recent: &Vec<Receipt>, merchant: &Address, now: u64) -> u32 {
    let _ = env;
    let mut count: u32 = 0;
    for r in recent.iter() {
        if r.merchant == *merchant && now.saturating_sub(r.timestamp) < HOUR_SECS {
            count += 1;
        }
    }
    count
}

/// Policy evaluation shared by `pay`, `pay_escalated` and `preview`.
/// Returns the USD value that would be booked.
fn check(
    env: &Env,
    policy: &Policy,
    merchant: &Address,
    amount: i128,
    escalated: bool,
    now: u64,
) -> Result<(i128, i128), Error> {
    if amount <= 0 {
        return Err(Error::AmountNotPositive);
    }
    if policy.paused {
        return Err(Error::Paused);
    }
    if policy.expiry != 0 && now > policy.expiry {
        return Err(Error::PolicyExpired);
    }
    if !policy.merchants.contains(merchant) {
        return Err(Error::MerchantNotAllowed);
    }
    let oracle_addr = instance_addr(env, DataKey::Oracle)?;
    let q = quote(env, &oracle_addr, policy.max_price_age).ok_or(Error::StaleOracle)?;
    let usd = amount * q.price / STROOP_PRICE_TO_MICRO_USD;
    if usd <= 0 {
        return Err(Error::AmountNotPositive);
    }
    if usd > policy.per_tx_cap {
        return Err(Error::OverPerTxCap);
    }
    let (spent_24h, recent) = window_spend(env, now);
    if merchant_count_1h(env, &recent, merchant, now) >= policy.velocity_max {
        return Err(Error::VelocityLimit);
    }
    let projected = spent_24h + usd;
    if projected > policy.daily_cap {
        return Err(Error::OverDailyCap);
    }
    let soft_cap = policy.daily_cap * (policy.soft_ratio_bp as i128) / BPS;
    if !escalated && projected > soft_cap {
        return Err(Error::NeedsOwnerApproval);
    }
    Ok((usd, spent_24h))
}

/// Settle a payment that already passed `check`.
fn charge_out(
    env: &Env,
    agent: &Address,
    merchant: &Address,
    amount: i128,
    memo: String,
    usd: i128,
    escalated: bool,
) -> Result<u64, Error> {
    let token_addr = token_addr(env)?;
    let vault = env.current_contract_address();
    let client = token::Client::new(env, &token_addr);
    if client.balance(&vault) < amount {
        return Err(Error::InsufficientVaultBalance);
    }
    client.transfer(&vault, merchant, &amount);

    let id: u64 = env.storage().instance().get(&DataKey::ReceiptCount).unwrap_or(0) + 1;
    env.storage().instance().set(&DataKey::ReceiptCount, &id);
    let total: i128 = env.storage().instance().get(&DataKey::SpentTotal).unwrap_or(0) + usd;
    env.storage().instance().set(&DataKey::SpentTotal, &total);

    let receipt = Receipt {
        id,
        agent: agent.clone(),
        merchant: merchant.clone(),
        amount,
        usd,
        memo,
        timestamp: env.ledger().timestamp(),
        escalated,
    };
    let mut recent: Vec<Receipt> = env
        .storage()
        .persistent()
        .get(&DataKey::Recent)
        .unwrap_or(Vec::new(env));
    recent.push_back(receipt.clone());
    while recent.len() > RECENT_LIMIT {
        let mut trimmed: Vec<Receipt> = Vec::new(env);
        for i in 1..recent.len() {
            trimmed.push_back(recent.get(i).unwrap());
        }
        recent = trimmed;
    }
    env.storage().persistent().set(&DataKey::Recent, &recent);
    bump(env, &DataKey::Recent);
    bump_instance(env);

    PaymentSettled {
        merchant: merchant.clone(),
        receipt_id: id,
        agent: agent.clone(),
        amount,
        usd,
        memo: receipt.memo.clone(),
        escalated,
    }
    .publish(env);
    Ok(id)
}

fn charge(
    env: &Env,
    agent: &Address,
    merchant: &Address,
    amount: i128,
    memo: String,
    escalated: bool,
) -> Result<u64, Error> {
    let policy = read_policy(env)?;
    let now = env.ledger().timestamp();
    let (usd, _) = check(env, &policy, merchant, amount, escalated, now)?;
    charge_out(env, agent, merchant, amount, memo, usd, escalated)
}
