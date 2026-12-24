// The whole story on testnet with throwaway accounts: the same two signatures, before and after the code is replaced.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Asset, Keypair, Operation, TransactionBuilder, nativeToScVal } from '@stellar/stellar-sdk';
import {
  LEDGERS_PER_HOUR, TESTNET, address, call, deploy, hex, newFundedAccount, prepare, read, run, server, signAndSend, simulate,
  transaction, upload,
} from './chain.mjs';
import { payload, withSignatures } from './request.mjs';
import { ERRORS, explain, tools } from './tools.mjs';

const XLM = Asset.native().contractId(TESTNET.networkPassphrase);
const AMOUNT = 100_000_000n; // 10 XLM

export async function runDemo({ log = console.log, evidencePath = '.demo/evidence.json' } = {}) {
  const evidence = { network: 'testnet', started: new Date().toISOString(), transactions: {}, refusals: {} };
  const note = (label, { hash: id }) => {
    evidence.transactions[label] = id;
    log(`  ${label.padEnd(36)} ${TESTNET.explorer}/tx/${id}`);
  };

  log('1. A treasury that needs two of its three owners, and a vault whose admin can replace its code');
  const [admin, treasury, courier, relayer] = await Promise.all([1, 2, 3, 4].map(newFundedAccount));
  const [ana, ben, chen] = [1, 2, 3].map(() => Keypair.random());
  note('make the treasury 2 of 3', await twoOfThree(treasury, [ana, ben, chen]));
  const vault = await deploy(admin, 'vault', [address(admin.publicKey()), address(XLM)]);
  note('deploy the vault', vault);
  const safe = treasury.publicKey();
  const deposit = (auth) => call(vault.id, 'deposit', [address(safe), nativeToScVal(AMOUNT, { type: 'i128' })], auth);
  const seal = (hours) => tools.seal.run({ tx: transaction(deposit()).toXDR(), hours, slack_percent: 0 });

  log('2. An agent prepares a deposit of 10 XLM and seals it. The owners see:');
  const first = await seal(24);
  const { calls, limits, pins, expires_in_hours: hours } = first;
  log(JSON.stringify({ calls, limits, pins, expires_in_hours: hours }, null, 2).replace(/^/gm, '  '));

  log('3. Ana signs, later Ben signs, then anyone can send it');
  const byAna = await tools.combine.run({ request: first.request, signatures: signature(ana, first.sign_these_bytes) });
  evidence.refusals['one signature of two'] = await refusal(() => prepared(byAna.request, courier));
  log(`  refused: one signature of two (${evidence.refusals['one signature of two']})`);
  const byBoth = await tools.combine.run({ request: byAna.request, signatures: signature(ben, first.sign_these_bytes) });
  const sent = await signAndSend(await prepared(byBoth.request, courier), courier);
  note('deposit through the guard', sent);

  log('4. The same two owners sign a second deposit three ways: sealed, the usual way, and as a whole transaction');
  const second = await seal(30 * 24);
  const sealed = await tools.combine.run({
    request: second.request, signatures: [ana, ben].map((owner) => signature(owner, second.sign_these_bytes)).join(','),
  });
  const waiting = await prepared(sealed.request, courier);
  const usual = await signedTheUsualWay(deposit(), [ana, ben]);
  const whole = await prepare(deposit(), safe);
  whole.sign(ana);

  log('5. Before either is sent, the admin replaces the code of the vault');
  const newCode = await upload(admin, 'vault_swapped');
  note('replace the code', await run(call(vault.id, 'upgrade', [nativeToScVal(Buffer.from(newCode, 'hex'))]), admin));

  log('6. The usual signatures still work, on code nobody read');
  const adminBefore = await balance(admin.publicKey());
  const lost = await run(deposit([usual]), relayer);
  note('deposit the usual way', lost);
  const taken = (await balance(admin.publicKey())) - adminBefore;
  log(`  recorded for the treasury: ${lost.value}. Sent on to the admin: ${taken / 10_000_000n} XLM`);

  log('7. The sealed signatures do not');
  const seen = await tools.check.run({ request: sealed.request });
  log(`  check says: ${seen.problems.join('; ')}`);
  const safeBefore = await balance(safe);
  const refused = await signAndSend(waiting, courier);
  note('sealed deposit, refused on the ledger', refused);
  log(`  the guard's reason: ${ERRORS[refused.contractError]}`);

  log('8. Neither does a whole transaction signed before the change: the ledger lists the code it needs');
  const wholeSent = await signAndSend(whole, ben);
  note('whole transaction, refused', wholeSent);

  log('9. Checks');
  const checks = {
    'the owners saw the most the treasury can spend': limits.length === 1 && limits[0].rule === 'spends at most 10 XLM',
    'the sealed deposit worked while the code was the same': sent.ok && sent.value === AMOUNT,
    'the usual signatures ran the replaced code': lost.value === 0n && taken === AMOUNT,
    'the tool saw the change before anything was sent': !seen.ready_to_sign,
    'the network refused the sealed deposit because the code changed': refused.status === 'FAILED' && ERRORS[refused.contractError] === 'CodeChanged',
    'a whole transaction signed before the change is refused too': wholeSent.status === 'FAILED',
    'the refused deposits moved nothing but the network fee': safeBefore - (await balance(safe)) < 10_000_000n,
  };
  for (const [label, ok] of Object.entries(checks)) log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);

  await mkdir(dirname(evidencePath), { recursive: true });
  await writeFile(evidencePath, `${JSON.stringify({ ...evidence, vault: vault.id, treasury: safe, sealed_request: sealed.request, checks }, null, 2)}\n`);
  log(`\nVault: ${TESTNET.explorer}/contract/${vault.id}\nEvidence: ${evidencePath}`);
  return Object.values(checks).every(Boolean);
}

/** An owner signs the bytes the tool shows, with their own key, outside the tool. */
const signature = (owner, bytes) => `${owner.publicKey()}:${hex(owner.sign(Buffer.from(bytes, 'hex')))}`;

const balance = (account) => read(XLM, 'balance', address(account));

async function prepared(request, sender) {
  const { transaction: ready } = await tools.prepare_send.run({ request, sender: sender.publicKey() });
  return TransactionBuilder.fromXDR(ready, TESTNET.networkPassphrase);
}

async function twoOfThree(treasury, owners) {
  const source = await server.getAccount(treasury.publicKey());
  const builder = new TransactionBuilder(source, { fee: '10000', networkPassphrase: TESTNET.networkPassphrase });
  for (const owner of owners) {
    builder.addOperation(Operation.setOptions({ signer: { ed25519PublicKey: owner.publicKey(), weight: 1 } }));
  }
  builder.addOperation(Operation.setOptions({ masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2 }));
  return signAndSend(builder.setTimeout(120).build(), treasury);
}

/** What wallets collect today: an authorization entry for the call itself. */
async function signedTheUsualWay(operation, owners) {
  const { result, latestLedger } = await simulate(operation);
  const expires = latestLedger + 30 * 24 * LEDGERS_PER_HOUR;
  const entry = await withSignatures(result.auth[0], expires, [], TESTNET.networkPassphrase);
  const bytes = payload({ entry, expiresAtLedger: expires }, TESTNET.networkPassphrase);
  const signatures = owners.map((owner) => ({ publicKey: owner.publicKey(), signature: hex(owner.sign(bytes)) }));
  return withSignatures(entry, expires, signatures, TESTNET.networkPassphrase);
}

async function refusal(attempt) {
  try {
    await attempt();
  } catch (error) {
    return explain(error);
  }
  throw new Error('expected a refusal, but the call was accepted');
}
