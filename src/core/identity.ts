import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson } from './canonical.js';
import type { HistoryEvent } from './types.js';

/**
 * Operator identity: ed25519 keys, a public-key registry (config/operators.json) and per-event signatures.
 * Only node:crypto is used, so a log can be verified offline with no extra dependency.
 */

export const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** One line of config/operators.json -> operators[]. An operator may have several keys; each key is its own credential lineage. */
export interface OperatorKeyEntry {
  operator_id: string;
  /** ed25519: raw 32 bytes as base64, or an SPKI PEM */
  public_key: string;
  created: string;
  revoked_at?: string;
}

/** Events with seq <= until_seq by `operator_id` may be unsigned: they predate signing. They never count as an independent check. */
export interface LegacyRule {
  until_seq: number;
  operator_id: string;
}

export interface OperatorsConfig {
  legacy?: LegacyRule;
  operators: OperatorKeyEntry[];
  /** key_ids (hex sha256 of the raw public key) of service keys: the only keys that may sign service events, and they sign nothing else */
  service_keys?: string[];
}

/** Service-level events (DESIGN section 6, BACKEND-MEMNET 7a): signed only by a service key, never by a contributor key. */
export const SERVICE_EVENT_TYPES = ['snapshot_marker', 'rebuild_marker'] as const;
export type ServiceEventType = (typeof SERVICE_EVENT_TYPES)[number];
export const isServiceEvent = (type: string): type is ServiceEventType => (SERVICE_EVENT_TYPES as readonly string[]).includes(type);

export interface ResolvedKey {
  key_id: string;
  operator_id: string;
  publicKey: KeyObject;
  created: string;
  revoked_at?: string;
}

export interface OperatorRegistry {
  legacy?: LegacyRule;
  keys: Map<string, ResolvedKey>;
  /** key_ids listed in service_keys that name a registered key */
  serviceKeys: Set<string>;
  /** problems in the registry file itself (bad key, duplicate key) */
  errors: string[];
}

export const EMPTY_REGISTRY: OperatorRegistry = { keys: new Map(), serviceKeys: new Set(), errors: [] };

export function parsePublicKey(s: string): KeyObject {
  const t = s.trim();
  if (t.includes('BEGIN PUBLIC KEY')) {
    const k = createPublicKey(t);
    if (k.asymmetricKeyType !== 'ed25519') throw new Error('not an ed25519 key');
    return k;
  }
  const raw = Buffer.from(t, 'base64');
  if (raw.length !== 32 || raw.toString('base64') !== t) throw new Error('expected 32 raw bytes as base64, or an SPKI PEM');
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, raw]), format: 'der', type: 'spki' });
}

export function publicKeyRaw(k: KeyObject): Buffer {
  return (k.export({ format: 'der', type: 'spki' }) as Buffer).subarray(-32);
}
export const publicKeyB64 = (k: KeyObject) => publicKeyRaw(k).toString('base64');
/** key_id: sha256 (hex) of the raw 32-byte public key. */
export const keyIdOf = (k: KeyObject) => createHash('sha256').update(publicKeyRaw(k)).digest('hex');
export const credentialOf = (keyId: string) => `key:${keyId}`;

export function buildRegistry(cfg: Partial<OperatorsConfig> | undefined): OperatorRegistry {
  const reg: OperatorRegistry = { keys: new Map(), serviceKeys: new Set(), errors: [], legacy: cfg?.legacy };
  for (const [i, o] of (cfg?.operators ?? []).entries()) {
    const label = `operators[${i}] (${o?.operator_id ?? '?'})`;
    try {
      if (typeof o.operator_id !== 'string' || !o.operator_id) throw new Error('operator_id missing');
      const publicKey = parsePublicKey(o.public_key);
      const key_id = keyIdOf(publicKey);
      if (reg.keys.has(key_id)) throw new Error(`public key already registered for ${reg.keys.get(key_id)!.operator_id}`);
      if (Number.isNaN(Date.parse(o.created))) throw new Error('created is not a date-time');
      if (o.revoked_at !== undefined && Number.isNaN(Date.parse(o.revoked_at))) throw new Error('revoked_at is not a date-time');
      reg.keys.set(key_id, { key_id, operator_id: o.operator_id, publicKey, created: o.created, revoked_at: o.revoked_at });
    } catch (e) {
      reg.errors.push(`${label}: ${(e as Error).message}`);
    }
  }
  for (const [i, k] of (cfg?.service_keys ?? []).entries()) {
    if (typeof k !== 'string' || !reg.keys.has(k)) reg.errors.push(`service_keys[${i}]: ${typeof k === 'string' ? `${k.slice(0, 12)}… is not a key in operators` : 'not a key_id'}`);
    else if (reg.serviceKeys.has(k)) reg.errors.push(`service_keys[${i}]: listed twice`);
    else reg.serviceKeys.add(k);
  }
  return reg;
}

// ---------- signing ----------

export interface Signer {
  key_id: string;
  publicKey: KeyObject;
  /** base64 ed25519 signature over the UTF-8 bytes of `text` */
  sign(text: string): string;
}

export function signerOf(privateKey: KeyObject): Signer {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('not an ed25519 key');
  const publicKey = createPublicKey(privateKey);
  return { key_id: keyIdOf(publicKey), publicKey, sign: (text) => edSign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64') };
}

export function defaultKeyFile(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.DATUMLEAF_KEY_FILE?.trim() || path.join(home, '.config', 'datumleaf', 'operator.key');
}

/** Read a private key file (PKCS#8 PEM). Refuses a file that group or others can read. Never echoes key material. */
export function loadSignerFile(file: string): Signer {
  if (!existsSync(file)) throw new Error(`key file ${file} does not exist (create one with: npm run keygen -- --operator <id>)`);
  if (process.platform !== 'win32') {
    const mode = statSync(file).mode & 0o777;
    if (mode & 0o077) throw new Error(`key file ${file} is accessible by group or others (mode ${mode.toString(8)}); run: chmod 600 ${file}`);
  }
  try {
    return signerOf(createPrivateKey(readFileSync(file, 'utf8')));
  } catch {
    throw new Error(`key file ${file} is not an ed25519 PKCS#8 PEM private key`);
  }
}

export interface GeneratedKey {
  file: string;
  key_id: string;
  public_key: string;
}

/** Create a new key file (mode 0600, never overwrites). Only the public half is returned. */
export function generateKeyFile(file: string): GeneratedKey {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }) as string, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
  return { file, key_id: keyIdOf(publicKey), public_key: publicKeyB64(publicKey) };
}

/** The bytes that are signed: the canonical JSON of the whole event except `hash` and `signature` (so seq, prev_hash, ts, type, principal, key_id and payload are bound). */
export function signingText(e: Omit<HistoryEvent, 'hash' | 'signature'> | HistoryEvent): string {
  const { hash: _h, signature: _s, ...rest } = e as HistoryEvent;
  return canonicalJson(rest);
}

// ---------- verification ----------

export type Identity =
  | { kind: 'signed'; operator_id: string; key_id: string }
  | { kind: 'legacy'; operator_id: string }
  | { kind: 'invalid'; error: string };

/** Check who wrote an event. Pure: depends only on the event and the registry. */
export function verifyIdentity(e: HistoryEvent, reg: OperatorRegistry): Identity {
  const bad = (error: string): Identity => ({ kind: 'invalid', error });
  const op = e.principal?.operator_id;
  const hasSig = e.signature !== undefined;
  const hasKey = e.key_id !== undefined;
  const service = isServiceEvent(e.type);
  if (!hasSig && !hasKey) {
    if (service) return bad(`a service event (${e.type}) must be signed by a service key; it is never legacy`);
    const l = reg.legacy;
    if (!l) return bad('unsigned event and no legacy rule in config/operators.json');
    if (e.seq > l.until_seq) return bad(`unsigned event after the legacy cutoff (seq ${e.seq} > legacy.until_seq ${l.until_seq}); sign it with an operator key`);
    if (op !== l.operator_id) return bad(`unsigned event by ${op}; only ${l.operator_id} may be unsigned (legacy, seq <= ${l.until_seq})`);
    return { kind: 'legacy', operator_id: op };
  }
  if (!hasSig || !hasKey) return bad('signature and key_id must both be present');
  const key = reg.keys.get(e.key_id!);
  if (!key) return bad(`unknown key ${e.key_id!.slice(0, 12)}… (not in config/operators.json)`);
  let ok = false;
  try {
    ok = edVerify(null, Buffer.from(signingText(e), 'utf8'), key.publicKey, Buffer.from(e.signature!, 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) return bad('signature does not verify (event altered, wrong key, or moved to another position in the chain)');
  if (op !== key.operator_id) return bad(`principal.operator_id ${op} is not the owner of the signing key (${key.operator_id})`);
  if (e.principal.credential !== credentialOf(key.key_id)) return bad(`principal.credential must be ${credentialOf(key.key_id)}`);
  const att = e.principal.agent_attestation?.operator_id;
  if (att !== undefined && att !== op) return bad(`agent_attestation.operator_id ${att} differs from principal.operator_id ${op}`);
  const t = Date.parse(e.ts);
  if (Number.isNaN(t)) return bad('ts is not a date-time');
  if (t < Date.parse(key.created)) return bad(`event ts is before the key was created (${key.created})`);
  if (key.revoked_at !== undefined && t >= Date.parse(key.revoked_at)) return bad(`key was revoked at ${key.revoked_at}; event ts ${e.ts} is not earlier`);
  const isServiceKey = reg.serviceKeys.has(key.key_id);
  if (service && !isServiceKey) return bad(`a service event (${e.type}) must be signed by a key listed in service_keys; ${key.operator_id}'s key is a contributor key`);
  if (!service && isServiceKey) return bad(`a service key signs only service events (${SERVICE_EVENT_TYPES.join(', ')}), not ${e.type}`);
  return { kind: 'signed', operator_id: key.operator_id, key_id: key.key_id };
}
