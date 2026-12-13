import { readFileSync } from 'node:fs';
import path from 'node:path';
import { appendEvent, credentialOf, defaultKeyFile, loadRegistry, loadSignerFile, type EventBody } from '../core/index.js';

// usage: npm run history:append -- <event-body.json> [data-root]
// body = { type, principal, payload, ts? }; seq, prev_hash, key_id, signature and hash are filled in.
// Signs with the key file (DATUMLEAF_KEY_FILE, default ~/.config/datumleaf/operator.key). principal.operator_id must
// be the owner of that key; credential is set to the key lineage. Unsigned appends do not exist.
const file = process.argv[2];
if (!file) {
  console.error('usage: history:append <event-body.json> [data-root]');
  process.exit(2);
}
const root = path.resolve(process.argv[3] ?? process.cwd());
const body = JSON.parse(readFileSync(file, 'utf8')) as EventBody;
const signer = loadSignerFile(defaultKeyFile());
const owner = loadRegistry(root).keys.get(signer.key_id)?.operator_id;
if (owner !== body.principal?.operator_id) {
  console.error(`history:append: your key belongs to ${owner ?? 'nobody in config/operators.json'}, not to ${body.principal?.operator_id}`);
  process.exit(1);
}
body.principal = { ...body.principal, credential: credentialOf(signer.key_id) };
const e = appendEvent(root, body, signer);
console.log(`appended #${e.seq} ${e.type} ${e.hash}`);
