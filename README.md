# Void If Altered

**For people who share control of a treasury, and for the agent that prepares their transactions.** On Stellar, a signature on a contract call covers the contract's address, the function and the arguments. It does not cover the contract's code. If the code is replaced while signatures are still being collected, the same signatures run code nobody read. Void If Altered ties a signature to the code that was there when the request was made. If the code changes, the signature stops working.

![Two owners sign a request. The contract code is replaced. The request is void, and 10 XLM stays in the treasury.](docs/card.png)

The demo shows it with one treasury, two owners and one deposit of 10 XLM. The owners sign it, and then the vault's admin replaces the code:

| The same deposit, sent after the code was replaced | Signatures collected the usual way | Signatures collected through Void If Altered |
|---|---|---|
| What the network does | [accepts it](https://stellar.expert/explorer/testnet/tx/2df9cfba99a7b1db7a0b4d35b01de13aa4f56ae22013a53cb78cef089b360fdb) | [refuses it: `CodeChanged`](https://stellar.expert/explorer/testnet/tx/c3c145818791fc43b80d7c62603f748f7ccabfed742034927b331d5b8c697da1) |
| Where the 10 XLM goes | to the admin | stays in the treasury |
| What the vault records for the treasury | 0 | nothing happened |

## How to run

You need Node 22.12 or newer. No wallet, no Rust, no keys: the demo makes throwaway testnet accounts.

```sh
git clone https://github.com/Driedsandwich/void-if-altered.git
cd void-if-altered
npm ci
npm run demo
```

It takes about a minute. It creates a treasury that needs two of three owners, deploys a vault, collects the signatures, replaces the vault's code, sends each version to Stellar testnet and prints a link for every transaction. It ends with seven checks and exits with an error if any of them fails.

### Look at a request that went void

One finished run stays on testnet until Stellar resets that network. This request carries both owners' valid signatures, and the vault behind it has changed:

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

Every transaction of the finished run is in [`example/run.json`](example/run.json). The deployed code is the wasm in `artifacts/`; its hashes are in `artifacts/SHA256SUMS`. The public servers say *why* a transaction failed for seven days only, for this run until 31 December 2026. After that they still show that it failed, and `npm run demo` makes a fresh refusal.

## How it works

1. **Seal.** You have an unsigned contract call from any wallet or website. `seal` simulates it, notes the hash of the code behind every contract it touches, and turns it into a call through the guard with a cap on what the signer can lose.
2. **Check and sign.** Each owner runs `check` and sees the call, the caps, the expiry and whether every contract still runs the noted code. They sign 32 bytes with their own key, wherever they keep it. `combine` adds the signature.
3. **Send.** Anyone can send the finished request. The guard checks the code, makes the call, checks the code again, and compares the signer's balances with the caps. If anything is off, the whole transaction is undone.

The guard is one small contract with no owner, no storage and no way to upgrade it. It never holds funds. The target contract needs no change and does not know it is there.

The check happens inside the transaction, not before it. A tool that looks at the code before signing cannot help once the signature has left your hands.

The rules and five properties that must always hold are in [docs/SPEC.md](docs/SPEC.md). The contract tests `invariant_1` to `invariant_5` check them one by one.

## What it builds on

Since Protocol 23 a Stellar contract can ask which code another contract runs ([CAP-68](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0068.md)). The guard is built on that. The gap between approving and executing is known elsewhere too: a draft for Ethereum, [EIP-8298](https://eips.ethereum.org/EIPS/eip-8298), says that whoever approves in advance the adoption of another contract's code should name the expected code hash. Void If Altered applies that idea to contract calls on Stellar, for signatures that are collected one by one, and it works with target contracts as they are.

## When you need it, and when you do not

You need it when signatures are collected apart from the transaction: several owners over hours or days, or one party signing what another will send. Stellar calls these authorization entries.

You do not need it when you sign a whole transaction yourself. That transaction lists the hash of the code it needs, so it already fails if the code is replaced. The demo sends one to show it ([refused](https://stellar.expert/explorer/testnet/tx/d6d3b22b436f947fa26152a7109301404aa8158fcca3f99227c9d2988e4b8c99)).

## For AI agents

Every command except the demo prints JSON and is also a tool over the Model Context Protocol. Add this to the MCP settings of your agent, with the full path to `cli/main.mjs` if it does not start in this folder:

```json
{ "mcpServers": { "void-if-altered": { "command": "node", "args": ["cli/main.mjs", "mcp"] } } }
```

An agent can seal a call, check a request, add signatures and prepare the transaction. No tool takes a secret key or signs. Everything `check` shows is decoded from the request itself, so the agent that prepared it cannot describe it as something else.

## What it does not do

- It does not say whether the code is good. Someone still has to read it; the signature then stays with what they read.
- It fixes code, not settings. An admin can still change a fee stored in the target. The caps limit what that can cost.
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
