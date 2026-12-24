import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { tools } from '../src/tools.mjs';

const cli = fileURLToPath(new URL('../main.mjs', import.meta.url));

test('an MCP client sees every tool and gets readable refusals', async (t) => {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'] }));
  t.after(() => client.close());
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), Object.keys(tools).sort());
  const refused = await client.callTool({ name: 'combine', arguments: { request: 'AAAA', signatures: 'nobody' } });
  assert.equal(refused.isError, true);
  assert.ok(refused.content[0].text.length > 0);
});

test('the command line explains a bad argument as JSON and exits 1', () => {
  const run = spawnSync(process.execPath, [cli, 'prepare_send', '--request', 'not base64!', '--sender', 'y'], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(JSON.parse(run.stderr).error, /request: .*sender: /);
});

test('an unknown command prints the usage and exits 2', () => {
  const run = spawnSync(process.execPath, [cli, 'nope'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /seal --tx … \[--hours …\] \[--slack_percent …\]/);
});
