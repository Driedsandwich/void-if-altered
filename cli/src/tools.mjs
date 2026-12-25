// One table of tools, served both as CLI commands and as MCP tools. Nothing here takes or uses a secret key.
import { readFile } from 'node:fs/promises';
import { Address, Keypair, StrKey, TransactionBuilder, scValToNative } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { LEDGERS_PER_HOUR, TESTNET, call, codeOf, hex, loadWasm, prepare, server, simulate, tokenInfo } from './chain.mjs';
import { decode, encode, guardArguments, payload, withSignatures } from './request.mjs';

const request = z.string().regex(/^[A-Za-z0-9+/]+=*$/, 'base64 text').describe('The request text printed by seal or combine');

export const tools = {
  seal: {
    description: 'Turn an unsigned contract call into a request that is only good for the code running now, with limits on what the signer can lose.',
    input: {
      tx: z.string().describe('Unsigned transaction (base64 XDR) with one contract call, from any tool or website'),
      hours: z.coerce.number().positive().max(720).default(24).describe('How long signatures stay valid'),
      slack_percent: z.coerce.number().min(0).max(100).default(0).describe('How much less than simulated the signer accepts to receive'),
    },
    run: async ({ tx, hours, slack_percent: slack }) => {
      const { target, functionName, args } = oneCall(tx);
      const plainCall = await simulate(call(target, functionName, args));
      const signer = onlySigner(plainCall.result.auth);
      const pins = await Promise.all(instances(plainCall, target).map(async (contract) => ({ contract, code: await codeOf(contract) })));
      const limits = netChanges(plainCall.events, signer).map(({ token, change }) => ({ token, minChange: lowered(change, slack) }));
      const guarded = await simulate(call(await sharedGuard(), 'call', guardArguments({ signer, pins, target, functionName, args, limits })));
      const expires = guarded.latestLedger + Math.floor(hours * LEDGERS_PER_HOUR);
      const text = encode(await withSignatures(guarded.result.auth[0], expires, [], TESTNET.networkPassphrase));
      return { request: text, ...await summary(text) };
    },
  },
  check: {
    description: 'Show what a request allows, who has signed it, and whether every contract still runs the code it was sealed for.',
    input: { request },
    run: ({ request: text }) => summary(text),
  },
  combine: {
    description: 'Add signatures to a request. Each is checked against the request before it is added.',
    input: { request, signatures: z.string().describe('One or more G…:hex pairs, separated by commas') },
    run: async ({ request: text, signatures }) => {
      const read = decode(text);
      const signed = new Map(read.signatures.map((one) => [one.publicKey, one]));
      for (const one of signatures.split(',').map(parseSignature)) {
        if (!Keypair.fromPublicKey(one.publicKey).verify(payload(read, TESTNET.networkPassphrase), Buffer.from(one.signature, 'hex'))) {
          throw new Error(`the signature of ${one.publicKey} is not for this request`);
        }
        signed.set(one.publicKey, one);
      }
      const combined = await withSignatures(read.entry, read.expiresAtLedger, signed.values(), TESTNET.networkPassphrase);
      const all = encode(combined);
      return { request: all, signed_by: decode(all).signatures.map(({ publicKey }) => publicKey) };
    },
  },
  prepare_send: {
    description: 'Prepare the transaction that carries a signed request. Any account can send it. Returns it unsigned.',
    input: { request, sender: z.string().refine(StrKey.isValidEd25519PublicKey, 'a G… address').describe('Account that pays the fee and signs the transaction') },
    run: async ({ request: text, sender }) => {
      const { problems } = await summary(text);
      if (problems.length) throw new Error(problems.join('; '));
      const { guard, callArguments, entry } = decode(text);
      const ready = await prepare(call(guard, 'call', callArguments, [entry]), sender);
      return { needs_signature_of: sender, transaction: ready.toXDR() };
    },
  },
};

/** The guard keeps no state and has no owner, so everyone can use the same one. */
async function sharedGuard() {
  return JSON.parse(await readFile(new URL('../../artifacts/testnet.json', import.meta.url), 'utf8')).guard;
}

async function summary(text) {
  const read = decode(text);
  const [{ sequence }, { hash: ours }, guardCode, codes, tokens] = await Promise.all([
    server.getLatestLedger(),
    loadWasm('guard'),
    codeOf(read.guard),
    Promise.all(read.pins.map(({ contract }) => codeOf(contract))),
    Promise.all(read.limits.map(({ token }) => tokenInfo(token))),
  ]);
  const pins = read.pins.map(({ contract, code }, i) => ({
    contract, code: code ?? 'built-in asset contract', still_runs_it: codes[i] === code,
  }));
  const problems = [
    ...(guardCode === ours ? [] : [`${read.guard} does not run this repository's guard contract`]),
    ...pins.filter((pin) => !pin.still_runs_it).map((pin) => `${pin.contract} no longer runs the code this request was made for`),
    ...(read.expiresAtLedger > sequence ? [] : ['the request has expired']),
  ];
  return {
    ready_to_sign: problems.length === 0,
    problems,
    signer: read.signer,
    calls: { contract: read.target, function: read.functionName, arguments: plain(read.arguments) },
    also_allowed_inside_that_call: plain(read.allowsInside),
    limits: read.limits.map(({ token, minChange }, i) => ({ token, rule: rule(minChange, tokens[i]) })),
    pins,
    expires_at_ledger: read.expiresAtLedger,
    expires_in_hours: Math.max(0, Math.round(((read.expiresAtLedger - sequence) / LEDGERS_PER_HOUR) * 10) / 10),
    sign_these_bytes: hex(payload(read, TESTNET.networkPassphrase)),
    signed_by: read.signatures.map(({ publicKey }) => publicKey),
  };
}

function oneCall(tx) {
  const { operations } = TransactionBuilder.fromXDR(tx, TESTNET.networkPassphrase);
  const [{ type, func }] = operations;
  if (operations.length !== 1 || type !== 'invokeHostFunction' || func.type !== 'hostFunctionTypeInvokeContract') {
    throw new Error('the transaction must hold exactly one contract call');
  }
  const { contractAddress, functionName, args } = func.value;
  return { target: Address.fromScAddress(contractAddress).toString(), functionName: functionName.toString(), args };
}

function onlySigner(auth) {
  const signers = new Set(auth.map(({ credentials }) => (
    Address.fromScAddress((credentials.addressV2 ?? credentials.address).address).toString()
  )));
  if (signers.size !== 1) throw new Error(`the call needs ${signers.size} signers; a request is for exactly one`);
  return [...signers][0];
}

/** Every contract the simulated call touched, the target first. */
function instances({ transactionData }, target) {
  const { readOnly, readWrite } = transactionData.build().resources.footprint;
  const found = [...readOnly, ...readWrite]
    .filter((key) => key.type === 'contractData' && key.value.key.type === 'scvLedgerKeyContractInstance')
    .map((key) => Address.fromScAddress(key.value.contract).toString());
  return [...new Set([target, ...found])];
}

/** What each token reports about the signer, added up. The guard compares these limits with real balances, not with reports. */
function netChanges(events, signer) {
  const changes = new Map();
  for (const { event } of events) {
    if (event.type.name !== 'contract' || !event.contractId) continue;
    const { topics, data } = event.body.value;
    const [kind, ...parties] = topics.map(scValToNative);
    const [from, to] = { transfer: parties, mint: [null, parties[0]], burn: parties, clawback: parties }[kind] ?? [];
    const received = kind !== 'burn' && kind !== 'clawback' && to === signer;
    if (from !== signer && !received) continue;
    const value = scValToNative(data);
    const amount = value?.amount ?? value;
    if (typeof amount !== 'bigint') continue;
    const token = StrKey.encodeContract(event.contractId.value);
    changes.set(token, (changes.get(token) ?? 0n) + (received ? amount : 0n) - (from === signer ? amount : 0n));
  }
  return [...changes].map(([token, change]) => ({ token, change }));
}

function lowered(change, slack) {
  return change > 0n ? (change * BigInt(Math.round((100 - slack) * 100))) / 10_000n : change;
}

function parseSignature(text) {
  const [, publicKey, signature] = /^\s*(G[A-Z2-7]{55}):([0-9a-f]{128})\s*$/i.exec(text) ?? [];
  if (!publicKey || !StrKey.isValidEd25519PublicKey(publicKey)) throw new Error('a signature looks like G…:128 hex digits');
  return { publicKey, signature: signature.toLowerCase() };
}

function rule(minChange, token) {
  const units = minChange < 0n ? -minChange : minChange;
  const amount = token ? `${decimal(units, token.decimals)} ${token.symbol}` : `${units} units`;
  return minChange > 0n ? `receives at least ${amount}` : `spends at most ${amount}`;
}

function decimal(units, places) {
  const digits = String(units).padStart(places + 1, '0');
  const rest = digits.slice(digits.length - places).replace(/0+$/, '');
  return digits.slice(0, digits.length - places) + (rest && `.${rest}`);
}

/** Contract values as JSON: whole numbers as text, bytes as hex. */
function plain(value) {
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Uint8Array) return hex(value);
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, plain(inner)]));
  return value;
}

export const ERRORS = { 1: 'CodeChanged', 2: 'NotPinned', 3: 'LimitBroken' };

/** One line a person or an agent can act on. */
export function explain(error) {
  if (error?.issues) return error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
  const text = String(error?.message ?? error);
  const code = /Error\(Contract, #(\d+)\)/.exec(text)?.[1];
  return code ? `the call was refused: ${ERRORS[code] ?? 'contract error'} (#${code})` : text.split('\n')[0];
}
