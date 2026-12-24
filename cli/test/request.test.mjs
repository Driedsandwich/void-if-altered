import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { Socket } from 'node:net'
import { after, before, mock, test } from 'node:test'
import {
  Address, Keypair, Networks, StrKey, nativeToScVal, scValToNative, xdr,
} from '@stellar/stellar-sdk'
import { z } from 'zod'
import { decode, encode, guardArguments, payload, withSignatures } from '../src/request.mjs'
import { explain, tools } from '../src/tools.mjs'

const network = Networks.TESTNET
const expiry = 1_000_123
const nonce = 9_007_199_254_740_997n
const bigArgument = (1n << 100n) + 123n

let networkAttempts = 0

function rejectNetwork() {
  networkAttempts += 1
  throw new Error('Unexpected network access in an offline test')
}

before(() => {
  mock.method(globalThis, 'fetch', rejectNetwork)
  mock.method(Socket.prototype, 'connect', rejectNetwork)
})

after(() => {
  mock.restoreAll()
  assert.equal(networkAttempts, 0)
})

function invoke(contract, functionName, args = [], subInvocations = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contract).toScAddress(),
        functionName,
        args,
      }),
    ),
    subInvocations,
  })
}

function entryFor(guard, fields, {
  rootFunction = 'call',
  rootArgs = guardArguments(fields),
  subInvocations = [],
  expiresAtLedger = expiry,
  entryNonce = nonce,
  credentialAddress = fields.signer,
  credentials = xdr.SorobanCredentials.sorobanCredentialsAddressV2(
    new xdr.SorobanAddressCredentials({
      address: Address.fromString(credentialAddress).toScAddress(),
      nonce: entryNonce,
      signatureExpirationLedger: expiresAtLedger,
      signature: xdr.ScVal.scvVec([]),
    }),
  ),
} = {}) {
  return new xdr.SorobanAuthorizationEntry({
    credentials,
    rootInvocation: invoke(guard, rootFunction, rootArgs, subInvocations),
  })
}

function fixture() {
  const signer = Keypair.random()
  const [guard, target, spend, unchanged, receive] = Array.from(
    { length: 5 }, () => Address.contract(randomBytes(32)).toString(),
  )
  const fields = {
    signer: signer.publicKey(),
    pins: [
      { contract: target, code: 'ab'.repeat(32) },
      { contract: spend, code: null },
      { contract: unchanged, code: 'cd'.repeat(32) },
      { contract: receive, code: null },
    ],
    target,
    functionName: 'swap',
    args: [nativeToScVal(bigArgument, { type: 'i128' }), xdr.ScVal.scvBool(true)],
    limits: [
      { token: spend, minChange: -bigArgument },
      { token: unchanged, minChange: 0n },
      { token: receive, minChange: bigArgument + 2n },
    ],
  }
  const tree = (amount) => [invoke(spend, 'transfer', [], [
    invoke(receive, 'record', [xdr.ScVal.scvU32(amount)]),
  ])]
  const subInvocations = tree(1)
  const entry = entryFor(guard, fields, { subInvocations })
  return { signer, guard, fields, tree, subInvocations, entry, request: entry.toXdr('base64') }
}

function sha256(value) {
  return createHash('sha256').update(value).digest()
}

function networkPayload(entry, passphrase = network) {
  const { address, nonce, signatureExpirationLedger } = entry.credentials.value
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
    new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
      networkId: sha256(passphrase),
      address,
      nonce,
      signatureExpirationLedger,
      invocation: entry.rootInvocation,
    }),
  )
  return sha256(preimage.toXdr())
}

function signatureFor(entry, keypair) {
  return {
    publicKey: keypair.publicKey(),
    signature: Buffer.from(keypair.sign(networkPayload(entry))).toString('hex'),
  }
}

function rawKey(publicKey) {
  return StrKey.decodeEd25519PublicKey(publicKey)
}

function sortByRawKey(signatures) {
  return [...signatures].sort((a, b) => Buffer.compare(rawKey(a.publicKey), rawKey(b.publicKey)))
}

function assertSignedRequest(request, unsignedEntry, signatures) {
  const sorted = sortByRawKey(signatures)
  const signature = xdr.ScVal.scvVec(sorted.map(({ publicKey, signature }) => nativeToScVal({
    public_key: rawKey(publicKey),
    signature: Buffer.from(signature, 'hex'),
  }, { type: { public_key: ['symbol', 'bytes'], signature: ['symbol', 'bytes'] } })))
  const { address, nonce, signatureExpirationLedger } = unsignedEntry.credentials.value
  const expectedEntry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address, nonce, signatureExpirationLedger, signature }),
    ),
    rootInvocation: unsignedEntry.rootInvocation,
  })

  // Compare wire order as well as the decoded view, which could sort on read.
  assert.equal(request, expectedEntry.toXdr('base64'))
  const decoded = decode(request)
  assert.deepEqual(decoded.signatures, sorted)
  assert.equal(decoded.expiresAtLedger, signatureExpirationLedger)
  return decoded
}

function combine(request, signatures) {
  return tools.combine.run({
    request,
    signatures: signatures.map(({ publicKey, signature }) => `${publicKey}:${signature}`).join(','),
  })
}

function assertCombined(result, entry, signatures) {
  assertSignedRequest(result.request, entry, signatures)
  assert.deepEqual([...result.signed_by].sort(), signatures.map(({ publicKey }) => publicKey).sort())
}

// The display may use BigInt or canonical decimal text. Reject lossy Numbers.
function exactInteger(value) {
  assert.ok(typeof value === 'bigint' || typeof value === 'string', 'Expected an exact integer')
  return typeof value === 'bigint' ? value.toString() : value
}

test('decode round-trips the guard arguments, credentials and two-level invocation tree', () => {
  const { guard, fields, subInvocations, entry, request } = fixture()
  assert.equal(encode(entry), request)
  const decoded = decode(request)
  assert.equal(decoded.guard, guard)
  assert.equal(decoded.signer, fields.signer)
  assert.deepEqual(decoded.pins, fields.pins)
  assert.equal(decoded.target, fields.target)
  assert.equal(decoded.functionName, fields.functionName)

  const args = decoded.arguments.map((arg) => xdr.ScVal.is(arg) ? scValToNative(arg) : arg)
  assert.equal(args.length, 2)
  assert.equal(exactInteger(args[0]), bigArgument.toString())
  assert.equal(args[1], true)
  assert.deepEqual(decoded.limits.map(({ token, minChange, min_change }) => ({
    token,
    minChange: exactInteger(minChange ?? min_change),
  })), fields.limits.map(({ token, minChange }) => ({ token, minChange: minChange.toString() })))
  assert.deepEqual(decoded.signatures, [])
  assert.equal(decoded.expiresAtLedger, expiry)

  const root = decoded.entry.rootInvocation
  assert.equal(root.subInvocations.length, 1)
  assert.equal(root.subInvocations[0].subInvocations.length, 1)
  assert.equal(root.subInvocations[0].toXdr('base64'), subInvocations[0].toXdr('base64'))
  assert.equal(decoded.entry.toXdr('base64'), request)
})

test('decode rejects malformed or mismatched requests', () => {
  const { guard, fields, subInvocations } = fixture()
  const rootArgs = guardArguments(fields)
  const invalidEntries = [
    ['root name other than call', { rootFunction: 'changed' }],
    ['too few guard arguments', { rootArgs: rootArgs.slice(0, -1) }],
    ['too many guard arguments', { rootArgs: [...rootArgs, xdr.ScVal.scvVoid()] }],
    ['different credential address', { credentialAddress: Keypair.random().publicKey() }],
    ['source-account credentials', { credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount() }],
  ]
  for (const [reason, overrides] of invalidEntries) {
    const entry = entryFor(guard, fields, { subInvocations, ...overrides })
    assert.throws(() => decode(entry.toXdr('base64')), Error, reason)
  }
  assert.throws(() => decode('! this is not base64 !'), Error)
})

test('payload equals the network hash for V2 address credentials', () => {
  const { entry, request } = fixture()
  const bytes = Buffer.from(payload(decode(request), network))
  assert.equal(bytes.length, 32)
  assert.deepEqual(bytes, networkPayload(entry))
})

test('payload changes for each signed field and for the network', () => {
  const { guard, fields, tree, subInvocations, request } = fixture()
  const original = Buffer.from(payload(decode(request), network))
  const guardFieldChanges = {
    signer: Keypair.random().publicKey(), // Change both copies consistently so decode succeeds.
    pins: [{ ...fields.pins[0], code: 'ef'.repeat(32) }, ...fields.pins.slice(1)],
    target: fields.pins[1].contract, // Already pinned, so the pin set stays the same.
    functionName: 'swap_again',
    args: [nativeToScVal(bigArgument + 1n, { type: 'i128' }), fields.args[1]],
    limits: [{ ...fields.limits[0], minChange: -bigArgument - 1n }, ...fields.limits.slice(1)],
  }
  for (const [field, value] of Object.entries(guardFieldChanges)) {
    const changed = entryFor(guard, { ...fields, [field]: value }, { subInvocations })
    const bytes = Buffer.from(payload(decode(changed.toXdr('base64')), network))
    assert.notDeepEqual(bytes, original, field)
  }
  const credentialOrTreeChanges = {
    'nested sub-invocation': { subInvocations: tree(2) },
    nonce: { entryNonce: nonce + 1n },
    expiry: { expiresAtLedger: expiry + 1 },
  }
  for (const [field, overrides] of Object.entries(credentialOrTreeChanges)) {
    const changed = entryFor(guard, fields, { subInvocations, ...overrides })
    const bytes = Buffer.from(payload(decode(changed.toXdr('base64')), network))
    assert.notDeepEqual(bytes, original, field)
  }
  assert.notDeepEqual(Buffer.from(payload(decode(request), Networks.PUBLIC)), original, 'network')
})

test('adding signatures at the same expiry leaves the payload unchanged', async () => {
  const { entry, request, signer } = fixture()
  const original = Buffer.from(payload(decode(request), network))
  const signatures = [signatureFor(entry, signer), signatureFor(entry, Keypair.random())]
  const signed = await withSignatures(entry, expiry, signatures, network)
  const decoded = assertSignedRequest(signed.toXdr('base64'), entry, signatures)
  assert.deepEqual(Buffer.from(payload(decoded, network)), original)
})

test('combine accepts one signature, a batch, and both sequential orders', async () => {
  const { signer, entry, request } = fixture()
  const a = signatureFor(entry, signer)
  const b = signatureFor(entry, Keypair.random())
  const onlyA = await combine(request, [a])
  const onlyB = await combine(request, [b])
  assertCombined(onlyA, entry, [a])
  assertCombined(onlyB, entry, [b])

  const batch = await combine(request, [a, b])
  const aThenB = await combine(onlyA.request, [b])
  const bThenA = await combine(onlyB.request, [a])
  assertCombined(batch, entry, [a, b])
  assert.deepEqual(aThenB, batch)
  assert.deepEqual(bThenA, batch)
})

test('combine stores signatures in ascending raw public-key order', async () => {
  const { entry, request } = fixture()
  // StrKey's base32 alphabet puts A–Z before 2–7, opposite the text sort here.
  let letterKey = Keypair.random()
  while (!/^GA[A-Z]/.test(letterKey.publicKey())) letterKey = Keypair.random()
  let digitKey = Keypair.random()
  while (!/^GA[2-7]/.test(digitKey.publicKey())) digitKey = Keypair.random()
  assert.ok(Buffer.compare(letterKey.rawPublicKey(), digitKey.rawPublicKey()) < 0)
  assert.ok(digitKey.publicKey() < letterKey.publicKey())

  const extraKeys = Array.from({ length: 4 }, () => Keypair.random())
  const signatures = [letterKey, digitKey, ...extraKeys].map((key) => signatureFor(entry, key))
  const descending = sortByRawKey(signatures).reverse()
  assertCombined(await combine(request, descending), entry, signatures)
})

test('combining a duplicate signature is idempotent within and across batches', async () => {
  const { signer, entry, request } = fixture()
  const signature = signatureFor(entry, signer)
  const once = await combine(request, [signature])
  assertCombined(once, entry, [signature])
  assert.deepEqual(await combine(request, [signature, signature]), once)
  assert.deepEqual(await combine(once.request, [signature]), once)
})

test('combine rejects a different payload, an impostor signature and malformed hex', async () => {
  const { signer, guard, fields, subInvocations, entry, request } = fixture()
  const otherEntry = entryFor(guard, fields, { subInvocations, entryNonce: nonce + 1n })
  const valid = signatureFor(entry, signer)
  const invalid = [
    ['signed for another request', signatureFor(otherEntry, signer)],
    ['signed by a key other than the claimed key', {
      ...valid, signature: signatureFor(entry, Keypair.random()).signature,
    }],
    ['wrong byte length', { ...valid, signature: valid.signature.slice(2) }],
    ['non-hex suffix', { ...valid, signature: `${valid.signature}g` }],
    ['dangling hex digit', { ...valid, signature: `${valid.signature}0` }],
  ]
  for (const [reason, signature] of invalid) {
    await assert.rejects(() => combine(request, [signature]), /signature (of|looks)/, reason)
  }
})

test('combine leaves a partially signed request intact after rejecting a batch', async () => {
  const { signer, entry, request } = fixture()
  const [a, b, c] = [signer, Keypair.random(), Keypair.random()]
    .map((key) => signatureFor(entry, key))
  const partial = await combine(request, [a])
  assertCombined(partial, entry, [a])
  await assert.rejects(() => combine(partial.request, [b, { ...c, signature: 'bad hex' }]), /signature looks/)
  assertSignedRequest(partial.request, entry, [a])
  assertCombined(await combine(partial.request, [c]), entry, [a, c])
})

test('combine refuses a Stellar secret seed without exposing it in errors', async () => {
  const { signer, request } = fixture()
  const secret = signer.secret()
  for (const input of [secret, `${signer.publicKey()}:${secret}`]) {
    // Assertion failures must not serialize the input, result, or exception.
    let rejected = false
    let leaked = false
    let explained = false
    try {
      await tools.combine.run({ request, signatures: input })
    } catch (error) {
      rejected = true
      leaked = [String(error), error?.message, error?.stack]
        .some((text) => typeof text === 'string' && text.includes(secret))
      try {
        const description = explain(error)
        explained = typeof description === 'string' && description.length > 0
        leaked ||= explained && description.includes(secret)
      } catch {
        // Only report that the explanation failed, even if it threw the seed.
      }
    }
    assert.equal(rejected, true, 'Expected secret input to be rejected')
    assert.equal(explained, true, 'Expected an error explanation')
    assert.equal(leaked, false, 'An error exposed the secret input')
  }
})

test('seal defaults to 24 hours and zero slack and enforces the numeric bounds', () => {
  const { hours, slack_percent } = tools.seal.input
  const schema = z.object({ hours, slack_percent })
  assert.deepEqual(schema.parse({}), { hours: 24, slack_percent: 0 })
  assert.deepEqual(schema.parse({ hours: 1, slack_percent: 100 }), { hours: 1, slack_percent: 100 })

  for (const value of [0, -1, Infinity]) {
    assert.equal(hours.safeParse(value).success, false, `hours: ${value}`)
  }
  for (const value of [-1, 101]) {
    assert.equal(slack_percent.safeParse(value).success, false, `slack_percent: ${value}`)
  }
})
