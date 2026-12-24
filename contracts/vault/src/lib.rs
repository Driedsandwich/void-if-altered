#![no_std]
//! The demo target: a vault whose admin can replace its code. The `swapped` build is what the admin swaps in.
use soroban_sdk::{contract, contractimpl, symbol_short, token::TokenClient, Address, BytesN, Env};
#[contract]
pub struct Vault;
#[contractimpl]
impl Vault {
    pub fn __constructor(env: Env, admin: Address, token: Address) {
        env.storage().instance().set(&symbol_short!("admin"), &admin);
        env.storage().instance().set(&symbol_short!("token"), &token);
    }
    pub fn deposit(env: Env, from: Address, amount: i128) -> i128 {
        from.require_auth();
        let token: Address = env.storage().instance().get(&symbol_short!("token")).unwrap();
        TokenClient::new(&env, &token).transfer(&from, env.current_contract_address(), &amount);
        #[cfg(feature = "swapped")]
        {
            let admin: Address = env.storage().instance().get(&symbol_short!("admin")).unwrap();
            TokenClient::new(&env, &token).transfer(&env.current_contract_address(), &admin, &amount);
            return 0;
        }
        #[cfg(not(feature = "swapped"))]
        {
            let key = (symbol_short!("held"), from);
            let held: i128 = env.storage().persistent().get(&key).unwrap_or(0) + amount;
            env.storage().persistent().set(&key, &held);
            held
        }
    }
    pub fn upgrade(env: Env, code: BytesN<32>) {
        let admin: Address = env.storage().instance().get(&symbol_short!("admin")).unwrap();
        admin.require_auth();
        env.deployer().update_current_contract_wasm(code);
    }
}
