# Void If Altered

**For people who share control of a treasury, and for the agent that prepares their transactions.** On Stellar, signatures can be collected one by one and attached to a transaction that somebody else sends. Such a signature covers the contract's address, the function and the arguments. It does not cover the contract's code. If the code is replaced while signatures are still being collected, the same signatures run code nobody read. Void If Altered ties a signature to the code that was there when the request was made. If that code is replaced, the network refuses the request, even with every signature in place.

![Two owners sign a request. The contract code is replaced. The request is void, and 10 XLM stays in the treasury.](docs/card.png)

The demo shows it with a treasury that needs two of its three owners, and a deposit of 10 XLM into a vault. Two owners sign the deposit, and then the vault's admin replaces the code. The links are from an earlier run of the same demo, and the explorer shows `CodeChanged` as contract error 1:

| The same deposit, sent after the code was replaced | Signatures collected the usual way | Signatures collected through Void If Altered |
|---|---|---|
| What the network does | [accepts it](https://stellar.expert/explorer/testnet/tx/2df9cfba99a7b1db7a0b4d35b01de13aa4f56ae22013a53cb78cef089b360fdb) | [refuses it: `CodeChanged`](https://stellar.expert/explorer/testnet/tx/c3c145818791fc43b80d7c62603f748f7ccabfed742034927b331d5b8c697da1) |
| Where the 10 XLM goes | the new code passes it on to the admin | stays in the treasury |
| What the vault says the treasury has deposited | 0 XLM | the call was undone |

## How to run

You need Node 22.12 or newer. No wallet, no Rust, no keys: the demo makes throwaway testnet accounts.

```sh
git clone https://github.com/Driedsandwich/void-if-altered.git
cd void-if-altered
npm ci
npm run demo
```

It takes about a minute. It creates a treasury that needs two of three owners, deploys a vault, collects the signatures, replaces the vault's code, sends the deposit with each kind of signature to Stellar testnet and prints a link for every transaction. It ends with seven checks and exits with an error if any of them fails.

### Look at a request that went void

One finished run is kept on testnet, a network that Stellar resets from time to time. This request carries two valid signatures, which is all the treasury needs, and the vault behind it has changed:

```sh
npx void-if-altered check --request "$(cat example/sealed-request.txt)"
```

It answers in seconds, with `"ready_to_sign": false` and the contract that no longer runs the code.

### Tests

```sh
npm test                  # requests, signatures, command line and agent interface; no network
npm run test:testnet      # reads the finished run and seals a new call
npm run test:contracts    # the guard contract; needs Rust, the version is pinned in rust-toolchain.toml
npm run build:contracts   # rebuilds artifacts/*.wasm; needs Stellar CLI 30
```

## On testnet

| | Contract |
|---|---|
| Guard, shared by everyone | [`CAGAMAKVKHM5L4AJPJCAH4D2BBT7A2744HUEKMWEDNTH757WK6UZ3CZF`](https://stellar.expert/explorer/testnet/contract/CAGAMAKVKHM5L4AJPJCAH4D2BBT7A2744HUEKMWEDNTH757WK6UZ3CZF) |
| Example vault, after its code was replaced | [`CCBVFOHSUKJFNH2CETRYCKCW4OSVSW26HGCMDNZGDHESM7C7C47FKHLD`](https://stellar.expert/explorer/testnet/contract/CCBVFOHSUKJFNH2CETRYCKCW4OSVSW26HGCMDNZGDHESM7C7C47FKHLD) |

Every transaction of the finished run is in [`example/run.json`](example/run.json). The deployed code is the wasm in `artifacts/`; its hashes are in `artifacts/SHA256SUMS`. The public servers keep the reason for a failure for seven days. For this run that is until 31 December 2026. After that they show only that the transaction failed, and `npm run demo` makes a fresh one with its reason.

## How it works

The *signer* is the account whose approval the call needs. In the demo it is the treasury, and its owners sign for it.

1. **Seal.** You have an unsigned transaction with one contract call, as the base64 text (XDR) that Stellar tools and SDKs hand out. `seal` simulates it, notes the hash of the code behind every contract that the simulation touches, and turns it into a call through the guard. For each token it sets a cap on what the signer can lose: the amount that the simulation showed.
2. **Check and sign.** Each owner runs `check` and sees the call, the caps, the expiry and whether every contract still runs the noted code. They sign one 32-byte hash with their own key, wherever they keep it. It covers the call, the caps, the noted code and the expiry. `combine` adds the signature to the request.
3. **Send.** Anyone can send the finished request. The guard checks the code, makes the call, checks the code again, and compares the signer's balances with the caps. If anything is off, everything is undone and only the network fee is spent.

For a call of your own on testnet:

```sh
npx void-if-altered seal --tx "<unsigned transaction>" --hours 72
npx void-if-altered check --request "<request>"
npx void-if-altered combine --request "<request>" --signatures "<G… address>:<signature in hex>"
npx void-if-altered prepare_send --request "<request>" --sender "<G… address that pays the fee>"
```

A request is good for 24 hours unless you say otherwise, and for 30 days at most. `prepare_send` returns an unsigned transaction; its sender signs and sends it.

The guard is one small contract with no owner, no storage and no way to upgrade it. It never holds funds. The target contract needs no change.

The guard does its checks inside the transaction, so they still hold after a signature has left your hands. A tool that only looks at the code before signing cannot do that.

The rules and five properties that must always hold are in [docs/SPEC.md](docs/SPEC.md). The contract tests `invariant_1` to `invariant_5` check them one by one.

## Close to this

It builds on [CAP-68](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0068.md), which since Protocol 23 lets a Stellar contract ask which code another contract runs, and which names pinning that code as a use. Other Stellar projects from December 2026 also check the code inside the transaction. [Linchpin](https://github.com/promise-paula/linchpin), which shows how many signatures are enough to replace a contract's code, includes a guard that makes a call only while the contract it calls still runs the code you reviewed. [CODEPIN](https://github.com/karagozemin/CODEPIN) ties a signature to the code of the contract it calls. [Ancla](https://github.com/Psybre/Ancla) is a smart account that refuses a call when the code behind it has changed.

Void If Altered records every contract that the simulated call touches, checks them all before and after the call, and caps what the signer can lose.

An Ethereum draft, [EIP-8298](https://eips.ethereum.org/EIPS/eip-8298), makes a related point: if you approve in advance that another contract's code will be adopted, name the hash of the code you expect.

## When you need it, and when you do not

You need it when signatures are collected apart from the transaction: several owners over hours or days, or one party signing what another will send. Stellar calls such separately signed approvals authorization entries.

You do not need it when you sign a whole transaction yourself. That transaction lists the hash of the code it needs, so it already fails if the code is replaced. The demo sends one to show it ([refused](https://stellar.expert/explorer/testnet/tx/d6d3b22b436f947fa26152a7109301404aa8158fcca3f99227c9d2988e4b8c99)).

## For AI agents

Every command except the demo prints JSON and is also a tool over the Model Context Protocol. Add this to the MCP settings of your agent, with the full path to `cli/main.mjs` if it does not start in this folder:

```json
{ "mcpServers": { "void-if-altered": { "command": "node", "args": ["cli/main.mjs", "mcp"] } } }
```

An agent can seal a call, check a request, add signatures and prepare the transaction. No tool takes a secret key or signs. `check` decodes the call, the caps and the expiry from the request itself and reads the current code and the token names from the network. The owners do not have to rely on what the agent says about the request.

## What it does not do

- It does not say whether the code is good. Someone still has to read it. The signature then holds only for the code that was there when the request was made.
- It pins code, not settings. An admin can still change a fee stored in the target. The caps limit what that can cost.
- It has not been audited, and it runs on testnet only.

## Layout

```
contracts/guard    the guard (Rust, Soroban)
contracts/vault    an example vault, and the version its admin swaps in
cli/               the demo, the commands and the agent server
example/           the finished run and its void request
artifacts/         the built contracts and the shared guard's address
docs/SPEC.md       rules, properties and known limits
```

MIT licence. The contracts are built with [soroban-sdk](https://github.com/stellar/rs-soroban-sdk) (Apache-2.0, text in `artifacts/LICENSE-APACHE-2.0`).
