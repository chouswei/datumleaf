import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { defaultKeyFile, generateKeyFile } from '../core/index.js';

/**
 * keygen --operator <id> [--out <file>]
 * Creates an ed25519 key file (mode 0600, never overwritten) and prints ONLY the public registry entry to add to
 * config/operators.json in a maintainer-reviewed PR. The private key is written to the key file and nowhere else.
 */
export function keygen(argv: string[], out: (s: string) => void = console.log, env: NodeJS.ProcessEnv = process.env, home?: string): number {
  const arg = (name: string) => {
    const i = argv.findIndex((a) => a === name || a.startsWith(name + '='));
    if (i < 0) return undefined;
    return argv[i].includes('=') ? argv[i].slice(name.length + 1) : argv[i + 1];
  };
  const operator = arg('--operator');
  if (!operator || !/^[A-Za-z0-9._:-]{1,80}$/.test(operator)) {
    console.error('usage: keygen --operator <operator-id> [--out <key-file>]   (operator-id: letters, digits, . _ : -)');
    return 2;
  }
  const file = path.resolve(arg('--out') ?? defaultKeyFile(env, home));
  let k;
  try {
    k = generateKeyFile(file);
  } catch (e) {
    console.error(`keygen: cannot create ${file}: ${(e as NodeJS.ErrnoException).code === 'EEXIST' ? 'file exists, refusing to overwrite' : (e as Error).message}`);
    return 1;
  }
  const entry = { operator_id: operator, public_key: k.public_key, created: new Date().toISOString() };
  out(`private key written to ${k.file} (mode 600). Keep it; it is never printed again and must never be committed.`);
  out(`key_id: ${k.key_id}`);
  out('Add this entry to "operators" in config/operators.json (PR for a maintainer to approve):');
  out(JSON.stringify(entry));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(keygen(process.argv.slice(2)));
