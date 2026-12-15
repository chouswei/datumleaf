// Deterministic ed25519 test keys. Fake operators only; these keys protect nothing.
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildRegistry, publicKeyB64, signerOf, type OperatorKeyEntry, type OperatorRegistry, type Signer } from '../../src/core/index.js';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** A key name is "<operator>" or "<operator>#<n>": a second key of the same operator. */
export const operatorOf = (name: string) => name.split('#')[0];

export function privateKeyOf(name: string) {
  const seed = createHash('sha256').update(`datumleaf-test-key:${name}`).digest();
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

const signers = new Map<string, Signer>();
export function signerFor(name: string): Signer {
  let s = signers.get(name);
  if (!s) signers.set(name, (s = signerOf(privateKeyOf(name))));
  return s;
}
export const keyIdFor = (name: string) => signerFor(name).key_id;
export const publicLine = (name: string): OperatorKeyEntry => ({ operator_id: operatorOf(name), public_key: publicKeyB64(createPublicKey(privateKeyOf(name))), created: '2025-01-01T00:00:00.000Z' });

export const TEST_KEYS = ['seed', 'alice', 'bob', 'bob#2', 'carol', 'dave', 'erin', 'maint', 'alice#2', 'o1', 'o2', 'o3', 'frank', 'mallory', 'svc'];
export const operatorEntries = (names: string[] = TEST_KEYS, over: Record<string, Partial<OperatorKeyEntry>> = {}) => names.map((n) => ({ ...publicLine(n), ...over[n] }));
export const testRegistry = (names: string[] = TEST_KEYS): OperatorRegistry => buildRegistry({ operators: operatorEntries(names) });

/** the key name whose key_id is `keyId` (among TEST_KEYS) */
export function nameOfKeyId(keyId: string): string {
  const n = TEST_KEYS.find((k) => keyIdFor(k) === keyId);
  if (!n) throw new Error('unknown test key id');
  return n;
}

/** Write a key file (0600) for `name` into a fresh temp dir and return its path. */
export function keyFileFor(name: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dl-key-'));
  const f = path.join(dir, 'operator.key');
  writeFileSync(f, privateKeyOf(name).export({ format: 'pem', type: 'pkcs8' }) as string, { mode: 0o600 });
  chmodSync(f, 0o600);
  return f;
}
