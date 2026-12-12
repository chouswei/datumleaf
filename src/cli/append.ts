import { readFileSync } from 'node:fs';
import path from 'node:path';
import { appendEvent, type EventBody } from '../core/index.js';

// usage: npm run history:append -- <event-body.json> [data-root]
// body = { type, principal, payload, ts? }; seq, prev_hash and hash are filled in.
const file = process.argv[2];
if (!file) {
  console.error('usage: history:append <event-body.json> [data-root]');
  process.exit(2);
}
const root = path.resolve(process.argv[3] ?? process.cwd());
const body = JSON.parse(readFileSync(file, 'utf8')) as EventBody;
const e = appendEvent(root, body);
console.log(`appended #${e.seq} ${e.type} ${e.hash}`);
