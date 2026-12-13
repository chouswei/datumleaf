#!/usr/bin/env node
import { existsSync } from 'node:fs';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server.js';

if (process.argv[2] === 'keygen') {
  const { keygen } = await import('../cli/keygen.js');
  process.exit(keygen(process.argv.slice(3)));
}

// usage: datumleaf [--data <dir>]  |  datumleaf keygen --operator <id> [--out <file>]   (default: the current directory)
function dataDir(argv: string[]): string {
  const i = argv.findIndex((a) => a === '--data' || a.startsWith('--data='));
  if (i < 0) return process.cwd();
  const v = argv[i].includes('=') ? argv[i].slice('--data='.length) : argv[i + 1];
  if (!v) {
    console.error('datumleaf: --data needs a directory');
    process.exit(2);
  }
  return path.resolve(v);
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.error('datumleaf [--data <dir>]\nLocal stdio MCP server for the Datumleaf spec dictionary. Writes are signed with your ed25519 key (DATUMLEAF_KEY_FILE, default ~/.config/datumleaf/operator.key); your operator id comes from the key registry (config/operators.json). Create a key: datumleaf keygen --operator <id>.');
  process.exit(0);
}

const root = dataDir(process.argv.slice(2));
if (!existsSync(path.join(root, 'data'))) console.error(`datumleaf: no data/ directory in ${root}; reads will be empty (use --data <dir>)`);
const server = createServer({ dataDir: root });
await server.connect(new StdioServerTransport());
console.error(`datumleaf: serving ${root} over stdio`);
