#![no_std]
//! Calls another contract only if it still runs the code the signer read. Rules: docs/SPEC.md.
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token::TokenClient, Address,
    BytesN, Env, Executable, Symbol, Val, Vec,
};

#[contracterror]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    CodeChanged = 1,
    NotPinned = 2,
    LimitBroken = 3,
}

/// A contract and the hash of the Wasm it must run; no hash for a built-in asset contract.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pin {
    pub contract: Address,
    pub code: Option<BytesN<32>>,
}

/// The least the signer's balance of `token` may change by: negative to cap spending, positive to demand a receipt.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Limit {
    pub token: Address,
    pub min_change: i128,
}

#[contractevent(data_format = "single-value")]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Called {
    #[topic]
    pub signer: Address,
    #[topic]
    pub target: Address,
    pub function: Symbol,
}

#[contract]
pub struct Guard;

#[contractimpl]
impl Guard {
    pub fn call(
        env: Env,
        signer: Address,
        pins: Vec<Pin>,
        target: Address,
        function: Symbol,
        args: Vec<Val>,
        limits: Vec<Limit>,
    ) -> Val {
        signer.require_auth();
        require_pinned(&env, &pins, &target);
        for limit in limits.iter() {
            require_pinned(&env, &pins, &limit.token);
        }
        require_code(&env, &pins);

        let mut before = Vec::new(&env);
        for limit in limits.iter() {
            before.push_back(TokenClient::new(&env, &limit.token).balance(&signer));
        }
        let value: Val = env.invoke_contract(&target, &function, args);

        require_code(&env, &pins);
        for (limit, before) in limits.iter().zip(before.iter()) {
            let after = TokenClient::new(&env, &limit.token).balance(&signer);
            // Saturating: a token that reports absurd balances must not turn into an overflow panic.
            if after.saturating_sub(before) < limit.min_change {
                panic_with_error!(&env, Error::LimitBroken);
            }
        }
        Called { signer, target, function }.publish(&env);
        value
    }

    /// The pinned contracts that do not run their pinned code now.
    pub fn changed(env: Env, pins: Vec<Pin>) -> Vec<Address> {
        let mut changed = Vec::new(&env);
        for pin in pins.iter().filter(|pin| !runs_pinned_code(pin)) {
            changed.push_back(pin.contract);
        }
        changed
    }
}

fn require_pinned(env: &Env, pins: &Vec<Pin>, contract: &Address) {
    if !pins.iter().any(|pin| pin.contract == *contract) {
        panic_with_error!(env, Error::NotPinned);
    }
}

fn require_code(env: &Env, pins: &Vec<Pin>) {
    if !pins.iter().all(|pin| runs_pinned_code(&pin)) {
        panic_with_error!(env, Error::CodeChanged);
    }
}

fn runs_pinned_code(pin: &Pin) -> bool {
    match pin.contract.executable() {
        Some(Executable::Wasm(hash)) => pin.code == Some(hash),
        Some(Executable::StellarAsset) => pin.code.is_none(),
        Some(Executable::Account) | None => false,
    }
}
