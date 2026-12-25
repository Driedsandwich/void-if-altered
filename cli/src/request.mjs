// A request is one authorization entry for the guard's `call`, as base64. This file reads and writes it; no network.
import {
  Address, Keypair, StrKey, authorizeEntry, buildAuthorizationEntryPreimage, buildInvocationTree, hash, nativeToScVal,
  scValToNative, xdr,
} from '@stellar/stellar-sdk';

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const { scvVec, scvMap, scvVoid, scvBytes, scvAddress } = xdr.ScVal;
const field = (name, value) => new xdr.ScMapEntry({ key: nativeToScVal(name, { type: 'symbol' }), val: value });
const contractAddress = (id) => scvAddress(Address.fromString(id).toScAddress());

/** Arguments of `call`. `args` are the target's own arguments, untouched. */
export function guardArguments({ signer, pins, target, functionName, args, limits }) {
  return [
    contractAddress(signer),
    scvVec(pins.map(({ contract, code }) => scvMap([
      field('code', code === null ? scvVoid() : scvBytes(Buffer.from(code, 'hex'))),
      field('contract', contractAddress(contract)),
    ]))),
    contractAddress(target),
    nativeToScVal(functionName, { type: 'symbol' }),
    scvVec(args),
    scvVec(limits.map(({ token, minChange }) => scvMap([
      field('min_change', nativeToScVal(minChange, { type: 'i128' })),
      field('token', contractAddress(token)),
    ]))),
  ];
}

export const encode = (entry) => entry.toXdr('base64');

/** Everything a signer needs to see, read from the entry itself. */
export function decode(text) {
  const entry = xdr.SorobanAuthorizationEntry.fromXdr(text, 'base64');
  const credentials = entry.credentials.type === 'sorobanCredentialsAddressV2' ? entry.credentials.addressV2 : null;
  const { function: authorized, subInvocations } = entry.rootInvocation;
  if (!credentials || authorized.type !== 'sorobanAuthorizedFunctionTypeContractFn') throw new Error('not a request made by seal');
  const { contractAddress: guard, functionName, args } = authorized.value;
  if (functionName.toString() !== 'call' || args.length !== 6) throw new Error('not a request made by seal');
  const [signer, pins, target, name, inner, limits] = args;
  const read = {
    guard: Address.fromScAddress(guard).toString(),
    signer: scValToNative(signer),
    pins: scValToNative(pins).map(({ contract, code }) => ({ contract, code: code ? hex(code) : null })),
    target: scValToNative(target),
    functionName: scValToNative(name),
    arguments: scValToNative(inner),
    limits: scValToNative(limits).map(({ token, min_change: minChange }) => ({ token, minChange })),
    allowsInside: subInvocations.flatMap((node) => flatten(buildInvocationTree(node))),
    expiresAtLedger: credentials.signatureExpirationLedger,
    signatures: signatures(credentials.signature),
  };
  if (read.signer !== Address.fromScAddress(credentials.address).toString()) throw new Error('the request names another signer than the one it needs');
  return { ...read, entry, callArguments: args };
}

function flatten({ type, args, invocations }) {
  const here = type === 'execute' ? { contract: args.source, function: args.function, arguments: args.args } : { creates: args };
  return [here, ...invocations.flatMap(flatten)];
}

function signatures(value) {
  if (value.type !== 'scvVec') return [];
  return scValToNative(value).map((one) => ({ publicKey: StrKey.encodeEd25519PublicKey(one.public_key), signature: hex(one.signature) }));
}

/** The 32 bytes every signer signs. They cover the call, the pins, the limits and the expiry, but not the signatures already added. */
export function payload({ entry, expiresAtLedger }, networkPassphrase) {
  return hash(buildAuthorizationEntryPreimage(entry, expiresAtLedger, networkPassphrase).toXdr());
}

/** The same entry with this expiry and these signatures, sorted by key as the network requires. */
export async function withSignatures(entry, expiresAtLedger, given, networkPassphrase) {
  const sorted = [...given]
    .map(({ publicKey, signature }) => ({ key: Keypair.fromPublicKey(publicKey).rawPublicKey(), signature: Buffer.from(signature, 'hex') }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
  const value = scvVec(sorted.map(({ key, signature }) => scvMap([
    field('public_key', scvBytes(key)), field('signature', scvBytes(signature)),
  ])));
  return authorizeEntry(entry, async () => ({ signatureScVal: value }), expiresAtLedger, networkPassphrase);
}
