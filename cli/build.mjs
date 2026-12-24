// Build the contracts and refresh artifacts/ (only needed after a contract change).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sums = [
  ['guard', 'guard', []],
  ['vault', 'vault', []],
  ['vault_swapped', 'vault', ['--features', 'swapped']],
].map(([name, crate, extra]) => {
  const out = mkdtempSync(join(tmpdir(), 'contract-build-'));
  execFileSync('stellar', ['contract', 'build', '--locked', '--optimize', '--package', crate, '--out-dir', out, ...extra], { cwd: root, stdio: 'inherit' });
  const bytes = readFileSync(join(out, `${crate}.wasm`));
  writeFileSync(join(root, 'artifacts', `${name}.wasm`), bytes);
  return `${createHash('sha256').update(bytes).digest('hex')}  ${name}.wasm`;
});
writeFileSync(join(root, 'artifacts/SHA256SUMS'), `${sums.join('\n')}\n`);
console.log(sums.join('\n'));
