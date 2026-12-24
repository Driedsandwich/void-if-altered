// Maintainers: deploy the shared guard on testnet and record it in artifacts/testnet.json.
import { writeFile } from 'node:fs/promises';
import { deploy, keepAlive, newFundedAccount } from './src/chain.mjs';

const account = await newFundedAccount();
const { id, hash, wasmHash } = await deploy(account, 'guard');
await keepAlive(account, [id], 120);
const record = { network: 'testnet', deployed: new Date().toISOString(), guard: id, code: wasmHash, transaction: hash };
await writeFile(new URL('../artifacts/testnet.json', import.meta.url), `${JSON.stringify(record, null, 2)}\n`);
console.log(id);
