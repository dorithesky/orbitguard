#![cfg(test)]

use super::*;
use soroban_sdk::{
    contract, contractimpl, symbol_short,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    Env, Vec,
};

/// SEP-40 mock: stores one price/timestamp pair, same XDR shape as Reflector.
#[contract]
pub struct MockOracle;

#[contractimpl]
impl MockOracle {
    pub fn set(env: Env, price: i128, timestamp: u64) {
        env.storage().instance().set(&symbol_short!("price"), &price);
        env.storage().instance().set(&symbol_short!("ts"), &timestamp);
    }

    pub fn lastprice(env: Env, _asset: OracleAsset) -> Option<oracle::PriceData> {
        let price: i128 = env.storage().instance().get(&symbol_short!("price")).unwrap_or(0);
        let ts: u64 = env.storage().instance().get(&symbol_short!("ts")).unwrap_or(0);
        Some(oracle::PriceData { price, timestamp: ts })
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }
}

const T0: u64 = 1_800_000_000;
/// Mock price: 1 XLM = 0.10 USD => 10^13 with 14 decimals.
const PRICE_10C: i128 = 10_000_000_000_000;
/// 10 XLM in stroops == 1.00 USD at the mock price.
const ONE_USD: i128 = 100_000_000;
const ONE_XLM: i128 = 10_000_000;

struct Ctx {
    env: Env,
    client: OrbitGuardClient<'static>,
    contract_id: Address,
    owner: Address,
    agent: Address,
    merchant_a: Address,
    merchant_b: Address,
    stranger: Address,
    token: Address,
    oracle: Address,
}

fn policy(_env: &Env, per_tx: i128, daily: i128, velocity: u32, merchants: Vec<Address>) -> Policy {
    Policy {
        per_tx_cap: per_tx,
        daily_cap: daily,
        soft_ratio_bp: 8_000,
        velocity_max: velocity,
        max_price_age: 900,
        expiry: 0,
        paused: false,
        merchants,
    }
}

fn setup_with(per_tx: i128, daily: i128, velocity: u32) -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant_a = Address::generate(&env);
    let merchant_b = Address::generate(&env);
    let stranger = Address::generate(&env);

    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token = sac.address();
    StellarAssetClient::new(&env, &token).mint(&owner, &(10_000 * ONE_XLM));

    let oracle = env.register(MockOracle, ());
    MockOracleClient::new(&env, &oracle).set(&PRICE_10C, &T0);

    let contract_id = env.register(OrbitGuard, ());
    let client = OrbitGuardClient::new(&env, &contract_id);
    client.initialize(&owner, &token, &oracle);
    client.set_agent(&owner, &agent);
    let merchants = Vec::from_array(&env, [merchant_a.clone(), merchant_b.clone()]);
    client.set_policy(&owner, &policy(&env, per_tx, daily, velocity, merchants));
    client.deposit(&owner, &(1_000 * ONE_XLM));

    Ctx { env, client, contract_id, owner, agent, merchant_a, merchant_b, stranger, token, oracle }
}

fn setup() -> Ctx {
    // per-tx $2, daily $5, soft line $4 (80%), velocity 3/hour/merchant.
    setup_with(2_000_000, 5_000_000, 3)
}

fn memo(env: &Env, s: &str) -> String {
    String::from_str(env, s)
}

fn balance(ctx: &Ctx, who: &Address) -> i128 {
    TokenClient::new(&ctx.env, &ctx.token).balance(who)
}

#[test]
fn initialize_sets_owner_and_agent() {
    let ctx = setup();
    assert_eq!(ctx.client.agent(), Some(ctx.agent.clone()));
    let snap = ctx.client.snapshot();
    assert_eq!(snap.owner, ctx.owner);
    assert_eq!(snap.token, ctx.token);
    assert_eq!(snap.policy.daily_cap, 5_000_000);
    assert_eq!(snap.receipt_count, 0);
    assert!(snap.oracle_ok);
    assert_eq!(snap.price, PRICE_10C);
}

#[test]
fn double_initialize_is_rejected() {
    let ctx = setup();
    let other = Address::generate(&ctx.env);
    assert_eq!(
        ctx.client.try_initialize(&other, &ctx.token, &ctx.oracle),
        Err(Ok(Error::AlreadyInitialized))
    );
}

#[test]
fn pay_inside_limits_moves_funds_and_records_receipt() {
    let ctx = setup();
    let before_vault = balance(&ctx, &ctx.contract_id);
    let before_merchant = balance(&ctx, &ctx.merchant_a);

    let id = ctx
        .client
        .pay(&ctx.agent, &ctx.merchant_a, &ONE_USD, &memo(&ctx.env, "invoice-1"));
    assert_eq!(id, 1);

    assert_eq!(balance(&ctx, &ctx.merchant_a), before_merchant + ONE_USD);
    assert_eq!(balance(&ctx, &ctx.contract_id), before_vault - ONE_USD);

    let receipts = ctx.client.recent_receipts();
    assert_eq!(receipts.len(), 1);
    let r = receipts.get(0).unwrap();
    assert_eq!(r.id, 1);
    assert_eq!(r.usd, 1_000_000); // $1.00 in micro-USD
    assert_eq!(r.amount, ONE_USD);
    assert_eq!(r.memo, memo(&ctx.env, "invoice-1"));
    assert!(!r.escalated);
}

#[test]
fn per_tx_cap_blocks_before_money_moves() {
    let ctx = setup();
    let before = balance(&ctx, &ctx.merchant_a);
    let over = 250_000_000; // $2.50 > $2 cap
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.merchant_a, &over, &memo(&ctx.env, "too-big")),
        Err(Ok(Error::OverPerTxCap))
    );
    assert_eq!(balance(&ctx, &ctx.merchant_a), before);
    assert_eq!(ctx.client.receipt_count(), 0);
}

#[test]
fn merchant_allowlist_is_enforced() {
    let ctx = setup();
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.stranger, &ONE_USD, &memo(&ctx.env, "x")),
        Err(Ok(Error::MerchantNotAllowed))
    );
}

#[test]
fn only_the_registered_agent_can_pay() {
    let ctx = setup();
    assert_eq!(
        ctx.client.try_pay(&ctx.stranger, &ctx.merchant_a, &ONE_USD, &memo(&ctx.env, "x")),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
fn non_owner_cannot_rotate_agent_or_withdraw() {
    let ctx = setup();
    assert_eq!(
        ctx.client.try_set_agent(&ctx.stranger, &ctx.stranger),
        Err(Ok(Error::Unauthorized))
    );
    assert_eq!(
        ctx.client.try_withdraw(&ctx.agent, &ctx.agent, &ONE_XLM),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
fn graduated_approval_band_needs_the_owner() {
    let ctx = setup();
    // $1.50 then $1.50 => $3.00, still below the $4 soft line.
    ctx.client.pay(&ctx.agent, &ctx.merchant_a, &150_000_000, &memo(&ctx.env, "a"));
    ctx.client.pay(&ctx.agent, &ctx.merchant_a, &150_000_000, &memo(&ctx.env, "b"));

    // A third $1.50 would reach $4.50: above the soft line, below the $5 cap.
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.merchant_a, &150_000_000, &memo(&ctx.env, "c")),
        Err(Ok(Error::NeedsOwnerApproval))
    );

    let id = ctx.client.pay_escalated(
        &ctx.agent,
        &ctx.owner,
        &ctx.merchant_a,
        &150_000_000,
        &memo(&ctx.env, "c-owner-approved"),
    );
    assert_eq!(id, 3);
    let receipts = ctx.client.recent_receipts();
    let last = receipts.get(receipts.len() - 1).unwrap();
    assert!(last.escalated);
    assert_eq!(last.usd, 1_500_000);
}

#[test]
fn daily_cap_blocks_the_third_two_dollar_payment() {
    let ctx = setup();
    ctx.client.pay(&ctx.agent, &ctx.merchant_a, &200_000_000, &memo(&ctx.env, "1"));
    ctx.client.pay(&ctx.agent, &ctx.merchant_b, &200_000_000, &memo(&ctx.env, "2"));
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.merchant_b, &200_000_000, &memo(&ctx.env, "3")),
        Err(Ok(Error::OverDailyCap))
    );
    // Escalation cannot break the hard daily cap either.
    assert_eq!(
        ctx.client.try_pay_escalated(
            &ctx.agent,
            &ctx.owner,
            &ctx.merchant_b,
            &200_000_000,
            &memo(&ctx.env, "3")
        ),
        Err(Ok(Error::OverDailyCap))
    );
}

#[test]
fn budget_is_a_rolling_24h_window_not_a_midnight_reset() {
    let ctx = setup();
    ctx.client.pay(&ctx.agent, &ctx.merchant_a, &200_000_000, &memo(&ctx.env, "day-1"));
    let snap = ctx.client.snapshot();
    assert_eq!(snap.spent_24h, 2_000_000);

    // One second shy of 24h: still inside the window.
    ctx.env.ledger().set_timestamp(T0 + DAY_SECS - 1);
    MockOracleClient::new(&ctx.env, &ctx.oracle).set(&PRICE_10C, &(T0 + DAY_SECS - 1));
    let snap = ctx.client.snapshot();
    assert_eq!(snap.spent_24h, 2_000_000);

    // Past 24h the old spend leaves the window and budget is available again.
    ctx.env.ledger().set_timestamp(T0 + DAY_SECS + 1);
    MockOracleClient::new(&ctx.env, &ctx.oracle).set(&PRICE_10C, &(T0 + DAY_SECS + 1));
    ctx.client.pay(&ctx.agent, &ctx.merchant_a, &200_000_000, &memo(&ctx.env, "day-2"));
    let snap = ctx.client.snapshot();
    assert_eq!(snap.spent_24h, 2_000_000);
    assert_eq!(snap.receipt_count, 2);
}

#[test]
fn per_merchant_hourly_velocity_is_enforced() {
    // per-tx $0.50, daily $5, velocity 3/hour.
    let ctx = setup_with(500_000, 5_000_000, 3);
    for i in 0..3 {
        ctx.client.pay(&ctx.agent, &ctx.merchant_a, &50_000_000, &memo(&ctx.env, "tick"));
        ctx.env.ledger().set_timestamp(T0 + 60 * (i as u64 + 1));
        MockOracleClient::new(&ctx.env, &ctx.oracle).set(&PRICE_10C, &(T0 + 60 * (i as u64 + 1)));
    }
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.merchant_a, &50_000_000, &memo(&ctx.env, "tick")),
        Err(Ok(Error::VelocityLimit))
    );
    // A different merchant is unaffected in the same hour.
    ctx.client.pay(&ctx.agent, &ctx.merchant_b, &50_000_000, &memo(&ctx.env, "other"));
}

#[test]
fn stale_oracle_fails_closed() {
    let ctx = setup();
    // Quote older than max_price_age (900s).
    MockOracleClient::new(&ctx.env, &ctx.oracle).set(&PRICE_10C, &(T0 - 1_000));
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.merchant_a, &ONE_USD, &memo(&ctx.env, "x")),
        Err(Ok(Error::StaleOracle))
    );
}

#[test]
fn pause_switch_stops_payments() {
    let ctx = setup();
    let mut p = policy(
        &ctx.env,
        2_000_000,
        5_000_000,
        3,
        Vec::from_array(&ctx.env, [ctx.merchant_a.clone(), ctx.merchant_b.clone()]),
    );
    p.paused = true;
    ctx.client.set_policy(&ctx.owner, &p);
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.merchant_a, &ONE_USD, &memo(&ctx.env, "x")),
        Err(Ok(Error::Paused))
    );
}

#[test]
fn expired_policy_is_enforced() {
    let ctx = setup();
    let mut p = policy(
        &ctx.env,
        2_000_000,
        5_000_000,
        3,
        Vec::from_array(&ctx.env, [ctx.merchant_a.clone(), ctx.merchant_b.clone()]),
    );
    p.expiry = T0 + 10;
    ctx.client.set_policy(&ctx.owner, &p);
    ctx.env.ledger().set_timestamp(T0 + 11);
    MockOracleClient::new(&ctx.env, &ctx.oracle).set(&PRICE_10C, &(T0 + 11));
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.merchant_a, &ONE_USD, &memo(&ctx.env, "x")),
        Err(Ok(Error::PolicyExpired))
    );
}

#[test]
fn preview_matches_what_pay_would_do() {
    let ctx = setup();
    let ok = ctx.client.preview(&ctx.merchant_a, &ONE_USD);
    assert_eq!(ok.verdict, 0);
    assert_eq!(ok.usd, 1_000_000);

    let too_big = ctx.client.preview(&ctx.merchant_a, &250_000_000);
    assert_eq!(too_big.verdict, Error::OverPerTxCap as u32);

    let unknown = ctx.client.preview(&ctx.stranger, &ONE_USD);
    assert_eq!(unknown.verdict, Error::MerchantNotAllowed as u32);

    ctx.client.pay(&ctx.agent, &ctx.merchant_a, &150_000_000, &memo(&ctx.env, "a"));
    ctx.client.pay(&ctx.agent, &ctx.merchant_a, &150_000_000, &memo(&ctx.env, "b"));
    let escalated = ctx.client.preview(&ctx.merchant_a, &150_000_000);
    assert_eq!(escalated.verdict, 10);
    assert_eq!(escalated.soft_cap, 4_000_000);
}

#[test]
fn agent_cannot_drain_the_vault_and_owner_can_withdraw() {
    let ctx = setup();
    let vault_before = balance(&ctx, &ctx.contract_id);
    let out = ctx.client.withdraw(&ctx.owner, &ctx.owner, &(100 * ONE_XLM));
    assert_eq!(out, vault_before - 100 * ONE_XLM);
    // Revoking the agent stops it entirely.
    ctx.client.clear_agent(&ctx.owner);
    assert_eq!(ctx.client.agent(), None);
    assert_eq!(
        ctx.client.try_pay(&ctx.agent, &ctx.merchant_a, &ONE_USD, &memo(&ctx.env, "x")),
        Err(Ok(Error::Unauthorized))
    );
}

#[test]
fn invalid_policy_is_rejected() {
    let ctx = setup();
    let bad = policy(
        &ctx.env,
        6_000_000, // per-tx cap above daily cap
        5_000_000,
        3,
        Vec::from_array(&ctx.env, [ctx.merchant_a.clone()]),
    );
    assert_eq!(ctx.client.try_set_policy(&ctx.owner, &bad), Err(Ok(Error::BadPolicy)));
}
