// Everything that touches the network.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  Account, Address, Contract, Keypair, Networks, Operation, SorobanDataBuilder, TransactionBuilder, contract, nativeToScVal, rpc,
  scValToNative, xdr,
} from '@stellar/stellar-sdk';

export const TESTNET = {
  rpcUrl: process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org',
  networkPassphrase: Networks.TESTNET,
  explorer: 'https://stellar.expert/explorer/testnet',
};
/** Ledgers close about every five seconds. */
export const LEDGERS_PER_HOUR = 720;

export const server = new rpc.Server(TESTNET.rpcUrl);
export const hex = (bytes) => Buffer.from(bytes).toString('hex');
export const address = (id) => new Address(id).toScVal();

export async function loadWasm(name) {
  const bytes = await readFile(new URL(`../../artifacts/${name}.wasm`, import.meta.url));
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex') };
}

/** The code hash a contract runs now; null for a built-in asset contract, undefined if there is no such contract. */
export async function codeOf(contractId) {
  const { entries } = await server.getLedgerEntries(new Contract(contractId).getFootprint());
  if (!entries.length) return undefined;
  const { executable } = entries[0].val.value.val.value;
  switch (executable.type) {
    case 'contractExecutableStellarAsset': return null;
    case 'contractExecutableWasm': return hex(executable.value.value);
    case 'contractExecutableExternalRef': return hex(await server.getExternalRefWasmHash(executable.externalRef));
    default: throw new Error(`${contractId} runs an unknown kind of code: ${executable.type}`);
  }
}

/** Symbol and decimals of a token, or null if the contract does not answer like one. */
export async function tokenInfo(contractId) {
  try {
    const [symbol, decimals] = await Promise.all(['symbol', 'decimals'].map((name) => read(contractId, name)));
    return { symbol: symbol === 'native' ? 'XLM' : symbol, decimals };
  } catch {
    return null;
  }
}

export async function read(contractId, name, ...args) {
  return scValToNative((await simulate(call(contractId, name, args))).result.retval);
}

export const call = (contractId, name, args, auth) => (
  Operation.invokeContractFunction({ contract: contractId, function: name, args, auth })
);

/** An unsigned transaction. Without a source it can only be simulated. */
export function transaction(operation, source = new Account(contract.NULL_ACCOUNT, '0')) {
  return new TransactionBuilder(source, { fee: '10000000', networkPassphrase: TESTNET.networkPassphrase })
    .addOperation(operation).setTimeout(300).build();
}

export async function simulate(operation, source) {
  const built = transaction(operation, source);
  const simulated = await server.simulateTransaction(built);
  if (simulated.error) throw new Error(simulated.error);
  return { ...simulated, built };
}

/** Ready to be signed by `sender`. Throws if the network would refuse it. */
export async function prepare(operation, sender) {
  const { built, ...simulated } = await simulate(operation, await server.getAccount(sender));
  return rpc.assembleTransaction(built, simulated).build();
}

// --- used by the demo and the maintainers' scripts, which hold their own throwaway keys ---

export async function newFundedAccount() {
  const keypair = Keypair.random();
  await server.fundAddress(keypair.publicKey());
  return keypair;
}

/** Sign, send and wait. A transaction that fails on the ledger is returned, not thrown. */
export async function signAndSend(built, keypair) {
  built.sign(keypair);
  const { hash } = await server.sendTransaction(built);
  const done = await server.pollTransaction(hash, { attempts: 30 });
  return {
    hash,
    ok: done.status === 'SUCCESS',
    status: done.status,
    value: done.returnValue && scValToNative(done.returnValue),
    contractError: contractErrorIn(done.diagnosticEventsXdr ?? []),
  };
}

/** The error code with which a contract stopped the transaction, if one did. */
function contractErrorIn(events) {
  return events.flatMap(({ event }) => event.body.value.topics.map(scValToNative))
    .find((topic) => topic?.type === 'contract' && 'code' in topic)?.code;
}

export async function run(operation, keypair) {
  const sent = await signAndSend(await prepare(operation, keypair.publicKey()), keypair);
  if (!sent.ok) throw new Error(`transaction ${sent.status}: ${sent.hash}`);
  return sent;
}

export async function upload(keypair, name) {
  const { bytes, hash } = await loadWasm(name);
  await run(Operation.uploadContractWasm({ wasm: bytes }), keypair);
  return hash;
}

export async function deploy(keypair, name, args = []) {
  const wasmHash = await upload(keypair, name);
  const { hash, value } = await run(Operation.createCustomContract({
    address: Address.fromString(keypair.publicKey()), wasmHash: Buffer.from(wasmHash, 'hex'), constructorArgs: args,
  }), keypair);
  return { id: value, hash, wasmHash };
}

export const i128 = (value) => nativeToScVal(value, { type: 'i128' });
export const symbol = (value) => nativeToScVal(value, { type: 'symbol' });

/** Keep contracts and their code on the live ledger for about `days` more. Anyone may pay for this. */
export async function keepAlive(keypair, ids, days) {
  const instances = ids.map((id) => new Contract(id).getFootprint());
  const { entries } = await server.getLedgerEntries(...instances);
  const code = entries.map(({ val }) => xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: val.value.val.value.executable.value.value })));
  const built = new TransactionBuilder(await server.getAccount(keypair.publicKey()), { fee: '10000000', networkPassphrase: TESTNET.networkPassphrase })
    .setSorobanData(new SorobanDataBuilder().setReadOnly([...instances, ...code]).build())
    .addOperation(Operation.extendFootprintTtl({ extendTo: days * 24 * LEDGERS_PER_HOUR })).setTimeout(120).build();
  return signAndSend(await server.prepareTransaction(built), keypair);
}
