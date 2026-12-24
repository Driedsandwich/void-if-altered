// Reads the finished example on testnet; run with `npm run test:testnet`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import { address, call, codeOf, loadWasm, transaction } from '../../src/chain.mjs';
import { tools } from '../../src/tools.mjs';

const read = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8').trim();
const example = JSON.parse(read('example/run.json'));
const request = read('example/sealed-request.txt');
const depositOf = (amount) => transaction(call(example.vault, 'deposit', [address(example.treasury), nativeToScVal(amount, { type: 'i128' })])).toXDR();

test('the shared guard on testnet runs the code in artifacts/', async () => {
  assert.equal(await codeOf(JSON.parse(read('artifacts/testnet.json')).guard), (await loadWasm('guard')).hash);
});

test('a request signed by both owners is reported as void after the code was replaced', async () => {
  const seen = await tools.check.run({ request });
  assert.equal(seen.signed_by.length, 2);
  assert.equal(seen.ready_to_sign, false);
  assert.ok(seen.problems.includes(`${example.vault} no longer runs the code this request was made for`));
  assert.deepEqual(seen.pins.map(({ still_runs_it: same }) => same), [false, true]);
  await assert.rejects(tools.prepare_send.run({ request, sender: Keypair.random().publicKey() }), /no longer runs the code/);
});

test('the ledger holds the refusal, and the usual signatures went through', async () => {
  const succeeded = async (label) => (
    await (await fetch(`https://horizon-testnet.stellar.org/transactions/${example.transactions[label]}`)).json()
  ).successful;
  assert.equal(await succeeded('sealed deposit, refused on the ledger'), false);
  assert.equal(await succeeded('whole transaction, refused'), false);
  assert.equal(await succeeded('deposit the usual way'), true);
});

test('an agent can seal a new call: every touched contract is pinned and spending is capped', async () => {
  const sealed = await tools.seal.run({ tx: depositOf(25_000_000n), hours: 2, slack_percent: 0 });
  assert.equal(sealed.ready_to_sign, true);
  assert.equal(sealed.signer, example.treasury);
  assert.equal(sealed.pins[0].contract, example.vault);
  assert.equal(sealed.pins.length, 2);
  assert.deepEqual(sealed.limits.map(({ rule }) => rule), ['spends at most 2.5 XLM']);
  assert.ok(sealed.expires_in_hours > 1.9 && sealed.expires_in_hours <= 2);
});
