# SPEC — a signature that is only good for the code that was read

## The gap
A Stellar signature on a contract call covers the contract's address, the function and the arguments. It does not cover the contract's code. If the code behind the address is replaced after people have signed, the same signature runs the new code. That matters when signatures are collected over hours or days, or when an agent signs what somebody else submits.

A signature on a *whole transaction* does not have this gap: the transaction lists the hash of the code it needs, so it fails once the code is replaced (step 8 of the demo). The gap is in *authorization entries*, the signatures that are collected separately and attached to a transaction somebody else sends.

## Terms
- *Signer*: the address whose authorization the call needs. It can be an ordinary account, a multisig account or a contract account.
- *Pin* `{contract, code}`: a contract and the SHA-256 of the Wasm it must run. `code` is empty for a built-in asset contract, whose code cannot be replaced.
- *Limit* `{token, min_change}`: after the call, the signer's balance of `token` minus the balance before must be at least `min_change`. Negative means "may spend at most this much", positive means "must receive at least this much".

## Contract
One contract with no owner, no storage and no upgrade function.

- `call(signer, pins, target, function, args, limits) -> value`, in this order:
  1. The signer authorizes this exact call: all six arguments.
  2. `target` and the token of every limit must be among the pins, otherwise `NotPinned`.
  3. Every pinned contract must run its pinned code, otherwise `CodeChanged`. A contract that does not exist, an account address, a built-in asset contract pinned with a hash, and a Wasm contract pinned without one are all `CodeChanged`. For a contract that follows a shared code reference, the code it resolves to now is what counts.
  4. The signer's balances for all limits are read.
  5. `target.function(args)` is called. An error in it fails the whole call.
  6. Every pin is checked again (`CodeChanged`), then every limit (`LimitBroken`).
  7. The event `called` (topics: signer, target; data: the function name as a bare symbol) is published and the target's value is returned unchanged.
- `changed(pins) -> addresses`: the pinned contracts that do not run their pinned code now, in the order given. Never fails because of a pin.

Errors: `CodeChanged = 1`, `NotPinned = 2`, `LimitBroken = 3`.

## Tool
A *request* is one unsigned or signed authorization entry for `call`, as base64 text. The call, the pins, the limits, the expiry and the signatures are decoded from the entry itself; there is no separate description that could disagree with it. The code that runs now, the token symbols and the time left are read from the network.

- `seal(tx, hours = 24, slack_percent = 0) -> request`. `tx` is an unsigned transaction with one contract call, from any tool or website.
  - The call is simulated. The signer is the one address whose authorization it needs; none or more than one is an error.
  - Pins: every contract whose instance appears in the simulated footprint, with the code it runs now.
  - Limits: for each token that reports a `transfer`, `mint`, `burn` or `clawback` touching the signer, the net change. A receipt is lowered by `slack_percent`; spending never is raised.
  - The result is simulated again through the guard, so a request that cannot work is never handed out.
- `check(request) -> summary`: signer, contract, function, arguments, limits, expiry, the 32 bytes to sign, who has signed, and for each pin whether the contract still runs that code. `ready_to_sign` is false if anything changed, if it expired, or if the entry is not a call to a contract that runs this repository's guard code.
- `combine(request, signatures) -> request`: adds signatures `G…:hex`. Each must be valid for this request; they are stored sorted by key, as the network requires. No secret key is ever an input.
- `prepare_send(request, sender) -> tx`: an unsigned transaction from `sender` that carries the request. Refuses if `check` finds a change or the network would refuse the call.

## What must always hold
1. If a pinned contract runs other code when the call arrives, nothing happens: no balance moves and the target is not called.
2. The authorization the target needs from the signer sits below `call` in the signed tree, so it cannot be cut out and used on the target directly.
3. The signer cannot end up outside a limit. If a limit is broken, everything the target did is undone.
4. Pins, target, function, arguments and limits cannot be altered after signing.
5. The contract never holds funds and has nothing to administer.

## Known limits
- Pins cover the contracts that are named. The tool names every contract the simulated call touches; a call that takes another path later can reach one that is not pinned. Limits are the second line of defence for that case.
- Code is pinned, not settings: an administrator can still change a fee or a price stored in the target. Limits bound what that can cost.
- A pinned contract whose own code replaces itself and restores itself within one call passes both checks. The code that does this is the code that was read.
- The contract does not say whether the code is good. Reading it is still the signer's job.
- Signatures in `combine` are for ordinary and multisig accounts (`G…`). A contract account signs the same 32 bytes, in the format its own code asks for.
