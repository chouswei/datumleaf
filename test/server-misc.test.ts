import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';
import { PACKAGE_ROOT } from '../src/core/index.js';
import { configuredOperator } from '../src/server/write.js';
import { TOOL_NAMES } from '../src/server/server.js';
import { makeStore } from './fixtures/store.js';

describe('no network', () => {
  it('server code has no fetch, http, net or websocket use', () => {
    const dir = path.join(PACKAGE_ROOT, 'src/server');
    const bad = /\bfetch\s*\(|XMLHttpRequest|WebSocket|from\s+['"](node:)?(https?|net|tls|dgram|dns|http2)['"]|require\(['"](node:)?(https?|net|tls)['"]\)|undici/;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const text = readFileSync(path.join(dir, f), 'utf8');
      expect(bad.test(text), `${f} must not touch the network`).toBe(false);
    }
  });
});

describe('operator identity', () => {
  it('prefers DATUMLEAF_OPERATOR_ID, then the config file, else none', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'dl-home-'));
    expect(configuredOperator({}, home)).toBeUndefined();
    mkdirSync(path.join(home, '.config/datumleaf'), { recursive: true });
    writeFileSync(path.join(home, '.config/datumleaf/config.json'), JSON.stringify({ operator_id: 'from-file' }));
    expect(configuredOperator({}, home)).toBe('from-file');
    expect(configuredOperator({ DATUMLEAF_OPERATOR_ID: 'from-env' }, home)).toBe('from-env');
  });
});

describe('stdio', () => {
  it('starts as a process and lists the 16 tools', async () => {
    const dir = makeStore();
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/server/index.ts', '--data', dir], cwd: PACKAGE_ROOT, stderr: 'ignore' });
    const client = new Client({ name: 'smoke', version: '0.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
      expect(tools).toHaveLength(16);
    } finally {
      await client.close();
    }
  }, 30000);

  it.skipIf(!existsSync(path.join(PACKAGE_ROOT, 'dist/server/index.js')))('the built dist/server/index.js runs the same way', async () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['dist/server/index.js', '--data', makeStore()], cwd: PACKAGE_ROOT, stderr: 'ignore' });
    const client = new Client({ name: 'smoke', version: '0.0.0' });
    await client.connect(transport);
    try {
      expect((await client.listTools()).tools).toHaveLength(16);
    } finally {
      await client.close();
    }
  }, 30000);
});
