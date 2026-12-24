use guard::{Guard, GuardClient, Limit, Pin};
use soroban_sdk::{
    auth::Context,
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    symbol_short,
    testutils::{
        storage::Instance as _, Address as _, EnvTestConfig, Events as _, MockAuth, MockAuthInvoke,
    },
    token, vec,
    xdr::{
        ContractEventBody, ContractEventType, Hash as XdrHash, HashIdPreimage,
        HashIdPreimageSorobanAuthorization, HostFunction, InvokeContractArgs, LedgerKey,
        Limits as XdrLimits, ScAddress, ScErrorCode, ScErrorType, ScVal, SorobanAuthorizationEntry,
        SorobanCredentials, WriteXdr,
    },
    Address, Bytes, BytesN, ContractExecutable, ContractExecutableRef, Env, Error, Executable,
    IntoVal, String, Symbol, TryFromVal, Val, Vec,
};

const CODE_CHANGED: Error = Error::from_contract_error(1);
const NOT_PINNED: Error = Error::from_contract_error(2);
const LIMIT_BROKEN: Error = Error::from_contract_error(3);
const INITIAL: i128 = 100;
const SPEND: i128 = 7;
const RECEIVE: i128 = 3;

// Exports version() -> Soroban Void. The module has no imports. Its
// contractenvmetav0 section declares host interface protocol 30.
const REPLACEMENT_WASM: &[u8] = b"\0asm\x01\0\0\0\x01\x05\x01\x60\0\x01\x7e\x03\x02\x01\0\
    \x07\x0b\x01\x07version\0\0\x0a\x06\x01\x04\0\x42\x02\x0b\
    \0\x1e\x11contractenvmetav0\0\0\0\0\0\0\0\x1e\0\0\0\0";

#[contracttype]
#[derive(Debug, Eq, PartialEq)]
pub struct Receipt {
    pub who: Address,
    pub units: i128,
    pub paid: bool,
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TargetError {
    Rejected = 71,
}

#[contractevent(data_format = "single-value")]
pub struct NumberReturned {
    pub value: u32,
}

#[contract]
pub struct Target;

fn mark(env: &Env) {
    let key = symbol_short!("runs");
    let count: u32 = env.storage().instance().get(&key).unwrap_or(0);
    env.storage().instance().set(&key, &(count + 1));
}

#[contractimpl]
impl Target {
    pub fn trade(
        env: Env,
        signer: Address,
        debit: Address,
        credit: Address,
        spend: i128,
        receive: i128,
    ) -> i128 {
        signer.require_auth();
        mark(&env);
        let target = env.current_contract_address();
        token::TokenClient::new(&env, &debit).transfer(&signer, &target, &spend);
        token::TokenClient::new(&env, &credit).transfer(&target, &signer, &receive);
        spend
    }

    pub fn fail(
        env: Env,
        signer: Address,
        debit: Address,
        credit: Address,
        spend: i128,
        receive: i128,
    ) -> Result<i128, TargetError> {
        Self::trade(env, signer, debit, credit, spend, receive);
        Err(TargetError::Rejected)
    }

    pub fn replace(env: Env, hash: BytesN<32>) -> u32 {
        mark(&env);
        #[allow(deprecated)]
        env.deployer().update_current_contract_wasm(hash);
        12
    }

    pub fn replace_other(env: Env, other: Address, hash: BytesN<32>) -> u32 {
        mark(&env);
        TargetClient::new(&env, &other).replace(&hash)
    }

    pub fn authorized(env: Env, signer: Address, value: u32) -> u32 {
        signer.require_auth();
        mark(&env);
        value
    }

    pub fn number(env: Env, value: u32) -> u32 {
        NumberReturned { value }.publish(&env);
        value
    }

    pub fn another(value: u32) -> u32 {
        value + 1
    }

    pub fn receipt(who: Address, units: i128) -> Receipt {
        Receipt {
            who,
            units,
            paid: true,
        }
    }

    pub fn nothing(env: Env) {
        mark(&env);
    }
}

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SignerError {
    Unapproved = 81,
}

// This contract account approves exactly one authorization payload. The host
// still enforces invocation matching and computes the payload for __check_auth.
#[contract]
pub struct ExactSigner;

#[contractimpl]
impl ExactSigner {
    pub fn __check_auth(
        env: Env,
        payload: Hash<32>,
        _signature: Val,
        _contexts: Vec<Context>,
    ) -> Result<(), SignerError> {
        let approved: Option<BytesN<32>> = env.storage().instance().get(&symbol_short!("approved"));
        if approved == Some(payload.to_bytes()) {
            Ok(())
        } else {
            Err(SignerError::Unapproved)
        }
    }
}

fn approve_tree(
    env: &Env,
    signer: &Address,
    root: &MockAuthInvoke<'_>,
) -> SorobanAuthorizationEntry {
    // Convert to XDR to get a fresh nonce and expiration. Use set_auths to
    // install the entry so the SDK leaves our custom account in place.
    let entry = SorobanAuthorizationEntry::from(MockAuth {
        address: signer,
        invoke: root,
    });
    let SorobanCredentials::Address(credentials) = &entry.credentials else {
        panic!("expected address credentials");
    };
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: XdrHash(env.ledger().network_id().to_array()),
        nonce: credentials.nonce,
        signature_expiration_ledger: credentials.signature_expiration_ledger,
        invocation: entry.root_invocation.clone(),
    });
    let bytes = preimage
        .to_xdr(XdrLimits::none())
        .expect("authorization XDR");
    let approved = env
        .crypto()
        .sha256(&Bytes::from_slice(env, &bytes))
        .to_bytes();
    env.as_contract(signer, || {
        env.storage()
            .instance()
            .set(&symbol_short!("approved"), &approved);
    });
    entry
}

fn executable(env: &Env, probe: &Address, contract: &Address) -> Option<Executable> {
    env.as_contract(probe, || contract.executable())
}

fn wasm_pin(env: &Env, contract: &Address) -> Pin {
    let Some(Executable::Wasm(hash)) = executable(env, contract, contract) else {
        panic!("expected a Wasm executable at {contract:?}");
    };
    Pin {
        contract: contract.clone(),
        code: Some(hash),
    }
}

fn asset_pin(contract: &Address) -> Pin {
    Pin {
        contract: contract.clone(),
        code: None,
    }
}

fn target_runs(env: &Env, target: &Address) -> u32 {
    env.as_contract(target, || {
        env.storage()
            .instance()
            .get(&symbol_short!("runs"))
            .unwrap_or(0)
    })
}

// Host call diagnostics survive rollback and distinguish an aborted call
// that never entered the target from one whose effects were later reverted.
fn invoked(env: &Env, address: &Address, function: &str) -> bool {
    let ScAddress::Contract(id) = address.try_into().expect("contract address XDR") else {
        panic!("expected a contract address");
    };
    env.host()
        .get_diagnostic_events()
        .expect("host call diagnostics")
        .0
        .iter()
        .any(|event| {
            let ContractEventBody::V0(event_body) = &event.event.body;
            event.event.type_ == ContractEventType::Diagnostic
                && matches!(
                    event_body.topics.as_slice(),
                    [ScVal::Symbol(kind), ScVal::Bytes(contract), ScVal::Symbol(name)]
                        if kind.0.as_slice() == b"fn_call"
                            && contract.0.as_slice() == id.0.as_slice()
                            && name.0.as_slice() == function.as_bytes()
                )
        })
}

#[derive(Clone)]
struct Call {
    signer: Address,
    pins: Vec<Pin>,
    target: Address,
    function: Symbol,
    args: Vec<Val>,
    limits: Vec<Limit>,
}

// Invoke at the host boundary for failure assertions. The SDK's try_call
// collapses host errors such as authorization failure to Context/InvalidAction.
fn try_invoke(
    env: &Env,
    contract: &Address,
    function: &str,
    args: Vec<Val>,
) -> Result<ScVal, Error> {
    env.host()
        .invoke_function(HostFunction::InvokeContract(InvokeContractArgs {
            contract_address: contract.try_into().expect("contract address XDR"),
            function_name: function.try_into().expect("function name XDR"),
            args: args.try_into().expect("invocation argument XDR"),
        }))
        .map_err(|error| error.error)
}

impl Call {
    fn args(&self, env: &Env) -> Vec<Val> {
        (
            &self.signer,
            &self.pins,
            &self.target,
            &self.function,
            &self.args,
            &self.limits,
        )
            .into_val(env)
    }

    fn root<'a>(
        &self,
        env: &Env,
        guard: &'a Address,
        sub_invokes: &'a [MockAuthInvoke<'a>],
    ) -> MockAuthInvoke<'a> {
        MockAuthInvoke {
            contract: guard,
            fn_name: "call",
            args: self.args(env),
            sub_invokes,
        }
    }

    fn authorize(&self, env: &Env, guard: &Address, sub_invokes: &[MockAuthInvoke<'_>]) {
        env.mock_auths(&[MockAuth {
            address: &self.signer,
            invoke: &self.root(env, guard, sub_invokes),
        }]);
    }

    fn run(&self, env: &Env, guard: &Address) -> Val {
        GuardClient::new(env, guard).call(
            &self.signer,
            &self.pins,
            &self.target,
            &self.function,
            &self.args,
            &self.limits,
        )
    }

    fn try_run(&self, env: &Env, guard: &Address) -> Result<ScVal, Error> {
        try_invoke(env, guard, "call", self.args(env))
    }
}

fn assert_auth_failure(result: Result<ScVal, Error>, context: &str) {
    assert!(
        matches!(result, Err(error) if error.is_type(ScErrorType::Auth)),
        "{context}: expected host authorization failure, got {result:?}"
    );
}

struct Fixture {
    env: Env,
    guard: Address,
    target: Address,
    signer: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let guard = env.register(Guard, ());
        let target = env.register(Target, ());
        let signer = Address::generate(&env);
        Self {
            env,
            guard,
            target,
            signer,
        }
    }

    fn call(&self, function: Symbol, args: Vec<Val>) -> Call {
        Call {
            signer: self.signer.clone(),
            pins: vec![&self.env, wasm_pin(&self.env, &self.target)],
            target: self.target.clone(),
            function,
            args,
            limits: Vec::new(&self.env),
        }
    }

    fn number(&self) -> Call {
        self.call(symbol_short!("number"), (42u32,).into_val(&self.env))
    }

    fn changed(&self, pins: &Vec<Pin>) -> Vec<Address> {
        GuardClient::new(&self.env, &self.guard).changed(pins)
    }

    fn assert_no_events(&self) {
        assert!(self.env.events().all().events().is_empty());
    }
}

struct Trade {
    fx: Fixture,
    debit: Address,
    credit: Address,
}

fn asset(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .address()
}

fn funded_asset(env: &Env, recipient: &Address, amount: i128) -> Address {
    let admin = Address::generate(env);
    let token = env
        .register_stellar_asset_contract_v2(admin.clone())
        .address();
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &token,
            fn_name: "mint",
            args: (recipient, amount).into_val(env),
            sub_invokes: &[],
        },
    }]);
    token::StellarAssetClient::new(env, &token).mint(recipient, &amount);
    env.set_auths(&[]);
    token
}

impl Trade {
    fn new() -> Self {
        let fx = Fixture::new();
        let debit = funded_asset(&fx.env, &fx.signer, INITIAL);
        let credit = funded_asset(&fx.env, &fx.target, INITIAL);
        Self { fx, debit, credit }
    }

    fn call(&self, function: Symbol, minimum_debit: i128, minimum_credit: i128) -> Call {
        let env = &self.fx.env;
        let mut call = self.fx.call(
            function,
            (&self.fx.signer, &self.debit, &self.credit, SPEND, RECEIVE).into_val(env),
        );
        call.pins.push_back(asset_pin(&self.debit));
        call.pins.push_back(asset_pin(&self.credit));
        call.limits = vec![
            env,
            Limit {
                token: self.debit.clone(),
                min_change: minimum_debit,
            },
            Limit {
                token: self.credit.clone(),
                min_change: minimum_credit,
            },
        ];
        call
    }

    fn authorize(&self, call: &Call, function: &str) {
        let env = &self.fx.env;
        call.authorize(
            env,
            &self.fx.guard,
            &[MockAuthInvoke {
                contract: &call.target,
                fn_name: function,
                args: call.args.clone(),
                sub_invokes: &[MockAuthInvoke {
                    contract: &self.debit,
                    fn_name: "transfer",
                    args: (&call.signer, &call.target, SPEND).into_val(env),
                    sub_invokes: &[],
                }],
            }],
        );
    }

    fn assert_balances(&self, spent: i128, received: i128) {
        let fx = &self.fx;
        let debit = token::TokenClient::new(&fx.env, &self.debit);
        let credit = token::TokenClient::new(&fx.env, &self.credit);
        assert_eq!(debit.balance(&fx.signer), INITIAL - spent);
        assert_eq!(debit.balance(&fx.target), spent);
        assert_eq!(credit.balance(&fx.signer), received);
        assert_eq!(credit.balance(&fx.target), INITIAL - received);
    }
}

#[test]
fn invariant_1_stale_pin_at_entry_prevents_target_invocation_and_balance_moves() {
    let trade = Trade::new();
    let fx = &trade.fx;
    let dependency = fx.env.register(Target, ());
    let old_pin = wasm_pin(&fx.env, &dependency);
    let replacement = fx.env.deployer().upload_contract_wasm(REPLACEMENT_WASM);
    let mut call = trade.call(symbol_short!("trade"), -SPEND, RECEIVE);
    call.pins.push_back(old_pin);

    // Capture the original pin before replacing the dependency's code.
    assert_eq!(
        TargetClient::new(&fx.env, &dependency).replace(&replacement),
        12
    );
    assert_eq!(wasm_pin(&fx.env, &dependency).code, Some(replacement));
    assert_eq!(fx.changed(&call.pins), vec![&fx.env, dependency]);

    trade.authorize(&call, "trade");
    assert_eq!(call.try_run(&fx.env, &fx.guard), Err(CODE_CHANGED));
    assert!(invoked(&fx.env, &fx.guard, "call"));
    assert!(!invoked(&fx.env, &fx.target, "trade"));
    assert!(!invoked(&fx.env, &trade.debit, "balance"));
    assert!(!invoked(&fx.env, &trade.credit, "balance"));
    fx.assert_no_events();
    trade.assert_balances(0, 0);
    assert_eq!(target_runs(&fx.env, &fx.target), 0);
}

#[test]
fn invariant_2_target_authorization_cannot_be_cut_out_of_guard_tree() {
    let fx = Fixture::new();
    let env = &fx.env;
    let signer = env.register(ExactSigner, ());
    let mut call = fx.call(
        Symbol::new(env, "authorized"),
        (&signer, 19u32).into_val(env),
    );
    call.signer = signer.clone();
    let child = [MockAuthInvoke {
        contract: &fx.target,
        fn_name: "authorized",
        args: call.args.clone(),
        sub_invokes: &[],
    }];
    let without_child = approve_tree(env, &signer, &call.root(env, &fx.guard, &[]));
    env.set_auths(&[without_child]);
    assert_auth_failure(
        call.try_run(env, &fx.guard),
        "authorizing Guard without its target",
    );
    assert_eq!(target_runs(env, &fx.target), 0);

    let entry = approve_tree(env, &signer, &call.root(env, &fx.guard, &child));

    env.set_auths(&[entry.clone()]);
    assert_auth_failure(
        try_invoke(env, &fx.target, "authorized", call.args.clone()),
        "replaying the full Guard authorization directly at the target",
    );

    // Cut the child out while retaining the same credentials and approved
    // payload. The new root matches the call, but is not the approved tree.
    let mut cut = entry.clone();
    cut.root_invocation = entry.root_invocation.sub_invocations[0].clone();
    env.set_auths(&[cut]);
    assert_auth_failure(
        try_invoke(env, &fx.target, "authorized", call.args.clone()),
        "replaying the extracted target authorization",
    );
    assert_eq!(target_runs(env, &fx.target), 0);

    env.set_auths(&[entry]);
    let result = call.run(env, &fx.guard);
    assert_eq!(u32::try_from_val(env, &result), Ok(19));
    assert_eq!(target_runs(env, &fx.target), 1);
}

#[test]
fn invariant_3_limit_broken_by_one_rolls_back_both_transfers_and_storage() {
    let trade = Trade::new();
    let fx = &trade.fx;
    let call = trade.call(symbol_short!("trade"), -SPEND + 1, RECEIVE);
    trade.authorize(&call, "trade");
    assert_eq!(call.try_run(&fx.env, &fx.guard), Err(LIMIT_BROKEN));
    fx.assert_no_events();
    trade.assert_balances(0, 0);
    assert_eq!(target_runs(&fx.env, &fx.target), 0);
}

#[test]
fn invariant_4_every_argument_is_bound_to_the_authorization() {
    let fx = Fixture::new();
    let env = &fx.env;
    let other_target = env.register(Target, ());
    let token = asset(env);
    let mut original = fx.number();
    original.signer = env.register(ExactSigner, ());
    original.pins.push_back(wasm_pin(env, &other_target));
    original.pins.push_back(asset_pin(&token));
    original.limits.push_back(Limit {
        token: token.clone(),
        min_change: 0,
    });

    let entry = approve_tree(env, &original.signer, &original.root(env, &fx.guard, &[]));
    // Each edit is independent. The alternate arguments would also be valid
    // calls with their own authorizations, so validation cannot mask a miss.
    let mut altered_pins = original.pins.clone();
    altered_pins.push_back(wasm_pin(env, &fx.guard));
    let changes = [
        (
            "signer",
            Call {
                signer: Address::generate(env),
                ..original.clone()
            },
        ),
        (
            "pins",
            Call {
                pins: altered_pins,
                ..original.clone()
            },
        ),
        (
            "target",
            Call {
                target: other_target,
                ..original.clone()
            },
        ),
        (
            "function",
            Call {
                function: symbol_short!("another"),
                ..original.clone()
            },
        ),
        (
            "args",
            Call {
                args: (43u32,).into_val(env),
                ..original.clone()
            },
        ),
        (
            "limits",
            Call {
                limits: vec![
                    env,
                    Limit {
                        token,
                        min_change: -1,
                    },
                ],
                ..original.clone()
            },
        ),
    ];
    for (name, altered) in changes {
        env.set_auths(&[entry.clone()]);
        assert_auth_failure(altered.try_run(env, &fx.guard), name);
        fx.assert_no_events();
    }

    env.set_auths(&[entry]);
    assert_eq!(
        u32::try_from_val(env, &original.run(env, &fx.guard)),
        Ok(42)
    );
}

#[test]
fn invariant_5_guard_has_no_custody_storage_or_upgrade_function() {
    let trade = Trade::new();
    let fx = &trade.fx;
    let env = &fx.env;
    let call = trade.call(symbol_short!("trade"), -SPEND, RECEIVE);

    for after_call in [false, true] {
        if after_call {
            trade.authorize(&call, "trade");
            assert_eq!(
                i128::try_from_val(env, &call.run(env, &fx.guard)),
                Ok(SPEND)
            );
        }
        for token in [&trade.debit, &trade.credit] {
            assert_eq!(token::TokenClient::new(env, token).balance(&fx.guard), 0);
        }
        assert!(fx.changed(&call.pins).is_empty());
        env.as_contract(&fx.guard, || {
            assert!(env.storage().instance().all().is_empty());
        });
        let guard_address: ScAddress = (&fx.guard).try_into().expect("Guard address XDR");
        let ledger = env.to_ledger_snapshot();
        assert!(ledger.ledger_entries.iter().all(|(key, _)| {
            !matches!(
                key.as_ref(),
                LedgerKey::ContractData(data)
                    if data.contract == guard_address
                        && data.key != ScVal::LedgerKeyContractInstance
            )
        }));
    }
    trade.assert_balances(SPEND, RECEIVE);
    let original = wasm_pin(env, &fx.guard).code;
    let update = env.deployer().upload_contract_wasm(REPLACEMENT_WASM);
    let attempted = try_invoke(env, &fx.guard, "upgrade", (update,).into_val(env));
    assert_eq!(
        attempted,
        Err(Error::from_type_and_code(
            ScErrorType::Context,
            ScErrorCode::MissingValue
        ))
    );
    assert_eq!(wasm_pin(env, &fx.guard).code, original);
}

#[test]
fn missing_target_pin_takes_precedence_over_invalid_extra_pin() {
    let fx = Fixture::new();
    let mut call = fx.number();
    call.pins = vec![&fx.env, asset_pin(&Address::generate(&fx.env))];
    // The unsigned call must fail before either pin check.
    fx.env.set_auths(&[]);
    assert_auth_failure(
        call.try_run(&fx.env, &fx.guard),
        "unsigned call with invalid pins",
    );
    call.authorize(&fx.env, &fx.guard, &[]);
    assert_eq!(call.try_run(&fx.env, &fx.guard), Err(NOT_PINNED));
    fx.assert_no_events();
}

#[test]
fn missing_second_limit_token_pin_is_rejected() {
    let trade = Trade::new();
    let fx = &trade.fx;
    let mut call = trade.call(symbol_short!("trade"), -SPEND, RECEIVE);
    call.pins.pop_back(); // Leave the target and debit token pinned.
    trade.authorize(&call, "trade");
    assert_eq!(call.try_run(&fx.env, &fx.guard), Err(NOT_PINNED));
    assert!(!invoked(&fx.env, &fx.target, "trade"));
    fx.assert_no_events();
}

#[test]
fn invalid_pins_are_code_changed_even_when_the_target_pin_is_valid() {
    let fx = Fixture::new();
    let env = &fx.env;
    let sac = env.register_stellar_asset_contract_v2(Address::generate(env));
    let token = sac.address();
    let account = sac.issuer().address();
    let missing = Address::generate(env);
    let other_wasm = env.register(Target, ());
    assert_eq!(executable(env, &fx.target, &missing), None);
    assert_eq!(
        executable(env, &fx.target, &account),
        Some(Executable::Account)
    );
    assert_eq!(
        executable(env, &fx.target, &token),
        Some(Executable::StellarAsset)
    );
    assert!(wasm_pin(env, &other_wasm).code.is_some());

    for (case, bad_pin) in [
        ("missing", asset_pin(&missing)),
        ("account", asset_pin(&account)),
        (
            "asset with a hash",
            Pin {
                contract: token,
                code: wasm_pin(env, &fx.target).code,
            },
        ),
        ("Wasm without a hash", asset_pin(&other_wasm)),
    ] {
        let mut call = fx.call(symbol_short!("nothing"), Vec::new(env));
        let bad_address = bad_pin.contract.clone();
        call.pins.push_back(bad_pin);
        assert_eq!(fx.changed(&call.pins), vec![env, bad_address], "{case}");
        call.authorize(env, &fx.guard, &[]);
        assert_eq!(call.try_run(env, &fx.guard), Err(CODE_CHANGED), "{case}");
        fx.assert_no_events();
        assert_eq!(target_runs(env, &fx.target), 0, "{case}");
    }
}

#[test]
fn target_code_replaced_before_call_invalidates_its_pin() {
    let fx = Fixture::new();
    let env = &fx.env;
    let call = fx.number();
    let old = wasm_pin(env, &fx.target).code;
    let replacement = env.deployer().upload_contract_wasm(REPLACEMENT_WASM);
    assert_eq!(TargetClient::new(env, &fx.target).replace(&replacement), 12);
    assert_ne!(Some(replacement.clone()), old);
    assert_eq!(wasm_pin(env, &fx.target).code, Some(replacement));
    call.authorize(env, &fx.guard, &[]);
    assert_eq!(call.try_run(env, &fx.guard), Err(CODE_CHANGED));
    fx.assert_no_events();
}

#[test]
fn target_self_upgrade_is_detected_before_limits_and_rolled_back() {
    let fx = Fixture::new();
    let env = &fx.env;
    let old = wasm_pin(env, &fx.target).code;
    let replacement = env.deployer().upload_contract_wasm(REPLACEMENT_WASM);
    assert_ne!(Some(replacement.clone()), old);
    let token = asset(env);
    let mut call = fx.call(symbol_short!("replace"), (&replacement,).into_val(env));
    call.pins.push_back(asset_pin(&token));
    call.limits.push_back(Limit {
        token,
        min_change: 1,
    });

    call.authorize(env, &fx.guard, &[]);
    assert_eq!(call.try_run(env, &fx.guard), Err(CODE_CHANGED));
    fx.assert_no_events();
    assert_eq!(wasm_pin(env, &fx.target).code, old);
    assert_eq!(target_runs(env, &fx.target), 0);

    assert_eq!(TargetClient::new(env, &fx.target).replace(&replacement), 12);
    assert_eq!(wasm_pin(env, &fx.target).code, Some(replacement));
    let version = env.invoke_contract::<Val>(&fx.target, &symbol_short!("version"), Vec::new(env));
    assert!(version.is_void());
}

#[test]
fn code_recheck_includes_pins_other_than_the_target() {
    let fx = Fixture::new();
    let env = &fx.env;
    let other = env.register(Target, ());
    let other_pin = wasm_pin(env, &other);
    let old = other_pin.code.clone();
    let replacement = env.deployer().upload_contract_wasm(REPLACEMENT_WASM);
    assert_ne!(Some(replacement.clone()), old);
    let mut call = fx.call(
        Symbol::new(env, "replace_other"),
        (&other, &replacement).into_val(env),
    );
    call.pins.push_back(other_pin);
    call.authorize(env, &fx.guard, &[]);
    assert_eq!(call.try_run(env, &fx.guard), Err(CODE_CHANGED));
    assert!(invoked(env, &other, "replace"));
    fx.assert_no_events();
    assert_eq!(wasm_pin(env, &other).code, old);
    assert_eq!(target_runs(env, &other), 0);
    assert_eq!(target_runs(env, &fx.target), 0);
}

#[test]
fn shared_executable_reference_is_pinned_by_resolved_hash() {
    let fx = Fixture::new();
    let env = &fx.env;
    let source = wasm_pin(env, &fx.target).code.expect("native Wasm hash");
    let replacement = env.deployer().upload_contract_wasm(REPLACEMENT_WASM);
    let tag = String::from_str(env, "shared");
    let follower = env.as_contract(&fx.target, || {
        env.executable_refs().set(&tag, &source);
        env.deployer()
            .with_current_contract([0; 32])
            .deploy_contract(
                ContractExecutable::ExternalRef(ContractExecutableRef {
                    owner: fx.target.clone(),
                    tag: tag.clone(),
                }),
                (),
            )
    });
    assert_eq!(wasm_pin(env, &follower).code, Some(source));
    let mut call = fx.number();
    call.target = follower.clone();
    call.pins = vec![env, wasm_pin(env, &follower)];

    assert!(fx.changed(&call.pins).is_empty());
    call.authorize(env, &fx.guard, &[]);
    assert_eq!(u32::try_from_val(env, &call.run(env, &fx.guard)), Ok(42));

    env.as_contract(&fx.target, || env.executable_refs().set(&tag, &replacement));
    assert_eq!(wasm_pin(env, &follower).code, Some(replacement));
    assert_eq!(fx.changed(&call.pins), vec![env, follower]);
    call.authorize(env, &fx.guard, &[]);
    assert_eq!(call.try_run(env, &fx.guard), Err(CODE_CHANGED));
    fx.assert_no_events();
}

#[test]
fn negative_and_positive_limits_allow_exactly_equal_changes() {
    let trade = Trade::new();
    let fx = &trade.fx;
    let call = trade.call(symbol_short!("trade"), -SPEND, RECEIVE);
    trade.authorize(&call, "trade");
    assert_eq!(
        i128::try_from_val(&fx.env, &call.run(&fx.env, &fx.guard)),
        Ok(SPEND)
    );
    trade.assert_balances(SPEND, RECEIVE);
    assert_eq!(target_runs(&fx.env, &fx.target), 1);
}

#[test]
fn positive_limit_allows_receiving_more_than_the_minimum() {
    let trade = Trade::new();
    let fx = &trade.fx;
    let call = trade.call(symbol_short!("trade"), -SPEND - 2, RECEIVE - 1);
    trade.authorize(&call, "trade");
    assert_eq!(
        i128::try_from_val(&fx.env, &call.run(&fx.env, &fx.guard)),
        Ok(SPEND)
    );
    trade.assert_balances(SPEND, RECEIVE);
}

#[test]
fn second_token_limit_broken_by_one_reverts_even_though_first_is_met() {
    let trade = Trade::new();
    let fx = &trade.fx;
    let call = trade.call(symbol_short!("trade"), -SPEND, RECEIVE + 1);
    trade.authorize(&call, "trade");
    assert_eq!(call.try_run(&fx.env, &fx.guard), Err(LIMIT_BROKEN));
    fx.assert_no_events();
    trade.assert_balances(0, 0);
    assert_eq!(target_runs(&fx.env, &fx.target), 0);
}

#[test]
fn target_error_fails_the_call_and_rolls_back_effects() {
    let trade = Trade::new();
    let fx = &trade.fx;
    let call = trade.call(symbol_short!("fail"), -SPEND, 0);
    trade.authorize(&call, "fail");
    let result = call.try_run(&fx.env, &fx.guard);
    assert!(
        result.is_err(),
        "Guard succeeded despite the target error: {result:?}"
    );
    assert!(invoked(&fx.env, &fx.target, "fail"));
    assert!(invoked(&fx.env, &trade.debit, "transfer"));
    assert!(invoked(&fx.env, &trade.credit, "transfer"));
    fx.assert_no_events();
    trade.assert_balances(0, 0);
    assert_eq!(target_runs(&fx.env, &fx.target), 0);
}

#[test]
fn struct_return_is_preserved() {
    let fx = Fixture::new();
    let env = &fx.env;
    let units = (1i128 << 100) + 31;
    let call = fx.call(symbol_short!("receipt"), (&fx.signer, units).into_val(env));
    call.authorize(env, &fx.guard, &[]);
    let expected: Val = Receipt {
        who: fx.signer,
        units,
        paid: true,
    }
    .into_val(env);
    let actual = call.run(env, &fx.guard);
    assert_eq!(
        ScVal::try_from_val(env, &actual).expect("return value XDR"),
        ScVal::try_from_val(env, &expected).expect("expected receipt XDR")
    );
}

#[test]
fn number_return_and_called_event_match_the_call() {
    let fx = Fixture::new();
    let env = &fx.env;
    let call = fx.number();
    call.authorize(env, &fx.guard, &[]);
    assert_eq!(u32::try_from_val(env, &call.run(env, &fx.guard)), Ok(42));
    let topics = vec![
        env,
        symbol_short!("called").into_val(env),
        fx.signer.into_val(env),
        fx.target.into_val(env),
    ];
    let target_topics = vec![env, Symbol::new(env, "number_returned").into_val(env)];
    assert_eq!(
        env.events().all(),
        vec![
            env,
            (fx.target.clone(), target_topics, 42u32.into_val(env)),
            (fx.guard.clone(), topics, call.function.into_val(env)),
        ]
    );
}

#[test]
fn void_return_is_preserved() {
    let fx = Fixture::new();
    let env = &fx.env;
    let call = fx.call(symbol_short!("nothing"), Vec::new(env));
    call.authorize(env, &fx.guard, &[]);
    assert!(call.run(env, &fx.guard).is_void());
    assert_eq!(target_runs(env, &fx.target), 1);
}

#[test]
fn changed_returns_empty_when_all_pins_match() {
    let fx = Fixture::new();
    let env = &fx.env;
    let token = asset(env);
    env.set_auths(&[]);
    assert!(fx
        .changed(&vec![env, asset_pin(&token), wasm_pin(env, &fx.target)])
        .is_empty());
}

#[test]
fn changed_filters_some_pins_in_input_order() {
    let fx = Fixture::new();
    let env = &fx.env;
    let first = Address::generate(env);
    let second = env.register(Target, ());
    let token = asset(env);
    env.set_auths(&[]);
    let pins = vec![
        env,
        asset_pin(&second),
        asset_pin(&token),
        asset_pin(&first),
        wasm_pin(env, &fx.target),
    ];
    assert_eq!(fx.changed(&pins), vec![env, second, first]);
}

#[test]
fn changed_returns_all_invalid_pins_in_input_order() {
    let fx = Fixture::new();
    let env = &fx.env;
    let first = Address::generate(env);
    let second = Address::generate(env);
    let wrong = Pin {
        contract: fx.target.clone(),
        code: Some(BytesN::from_array(env, &[99; 32])),
    };
    assert_ne!(wrong.code, wasm_pin(env, &fx.target).code);
    env.set_auths(&[]);
    let pins = vec![env, asset_pin(&second), wrong, asset_pin(&first)];
    assert_eq!(fx.changed(&pins), vec![env, second, fx.target, first]);
}

#[test]
fn empty_pins_report_no_changes_but_cannot_authorize_any_target() {
    let fx = Fixture::new();
    let env = &fx.env;
    let mut call = fx.number();
    call.pins = Vec::new(env);
    env.set_auths(&[]);
    assert!(fx.changed(&call.pins).is_empty());
    call.authorize(env, &fx.guard, &[]);
    assert_eq!(call.try_run(env, &fx.guard), Err(NOT_PINNED));
    fx.assert_no_events();
}
