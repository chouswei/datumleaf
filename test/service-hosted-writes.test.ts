// Hosted writes (#13): prepare, sign (the contributor, off the service), submit. Fake test data and test keys only.
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitStore, headOf, loadStore, signerOf, signingText, validateStore, verifyChain, verifyIdentity, type Principal } from '../src/core/index.js';
import type { Plan } from '../src/server/apply.js';
import { hostedCtx, prepare, type HostedCtx, type HostedWriteRequest, type PreparedResult } from '../src/service/prepare.js';
import { submit } from '../src/service/submit.js';
import { keyIdFor, operatorEntries, signerFor } from './fixtures/keys.js';
import { REC0, auditLines, commitCount, dirty, ids, makeStore, sh, type Who } from './fixtures/store.js';

const T0 = Date.parse('2030-01-01T09:00:00.000Z'); // later than the fixture's events, so ts is the clock's
const bob: Who = { op: 'bob', family: 'gpt' };
const carol: Who = { op: 'carol', family: 'gemini' };
const svc: Who = { op: 'svc', family: 'claude' };

let dir: string;
let clock: number;
let ctx: HostedCtx;
beforeEach(() => {
  dir = makeStore();
  clock = T0;
  ctx = hostedCtx({ root: dir, store: new GitStore(dir), ttlMs: 60_000, now: () => clock });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** a dispute on REC0: one event, as the dispute tool plans it */
const disputePlan = (reason = 'vandalism') => (_v: unknown, _who: Principal): Plan => ({
  events: [{ type: 'dispute', payload: { target: { spec_id: REC0.spec_id }, reason } }], specId: REC0.spec_id, summary: `dispute ${REC0.spec_id} (${reason})`,
});

function request(w: Who, keyName = w.op, over: Partial<HostedWriteRequest> = {}): HostedWriteRequest {
  return { tool: 'dispute', key_id: keyIdFor(keyName), build: disputePlan(), ...ids(w), ...over };
}

async function prepared(w: Who, keyName = w.op, over: Partial<HostedWriteRequest> = {}): Promise<PreparedResult> {
  const r = await prepare(ctx, request(w, keyName, over));
  expect(r, JSON.stringify(r.validation)).toMatchObject({ ok: true, effect: 'prepared' });
  return r as PreparedResult;
}

const sign = (keyName: string, text: string) => signerFor(keyName).sign(text);
const errorsOf = () => validateStore(loadStore(dir), { skipSysml: true }).filter((i) => i.severity === 'error');

function setOperators(over: Record<string, Record<string, string>>) {
  writeFileSync(path.join(dir, 'config/operators.json'), JSON.stringify({ operators: operatorEntries(undefined, over) }, null, 2) + '\n');
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'operators');
}

/** list `names` (test key names) in service_keys of the fixture store's operators.json (the temp store, never the repo's config/) */
function setServiceKeys(names: string[]) {
  writeFileSync(path.join(dir, 'config/operators.json'), JSON.stringify({ operators: operatorEntries(), service_keys: names.map(keyIdFor) }, null, 2) + '\n');
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'service keys');
}

/** what a refused write must leave untouched: the audit log, the commits, the worktree and the store head */
const storeState = () => ({ lines: auditLines(dir), commits: commitCount(dir), dirty: dirty(dir), head: headOf(loadStore(dir).events) });

describe('prepare', () => {
  it('allocates the next seq, prev_hash and ts and returns the canonical signing text, writing nothing', async () => {
    const before = { lines: auditLines(dir), commits: commitCount(dir) };
    const last = loadStore(dir).events.at(-1)!;
    const p = await prepared(bob);
    expect(p.event).toMatchObject({ seq: last.seq + 1, prev_hash: last.hash, ts: new Date(T0).toISOString(), type: 'dispute', key_id: keyIdFor('bob') });
    expect(p.event.principal).toMatchObject({ operator_id: 'bob', credential: `key:${keyIdFor('bob')}` });
    expect(p.event).not.toHaveProperty('signature');
    expect(p.event).not.toHaveProperty('hash');
    expect(p.signing_text).toBe(signingText(p.event));
    expect(p.prepare_id).toMatch(/^[0-9a-f]{32}$/);
    expect(p.expires_at).toBe(new Date(T0 + 60_000).toISOString());
    expect(p).toMatchObject({ state_after: 'extracted', disputed: true });
    expect({ lines: auditLines(dir), commits: commitCount(dir), dirty: dirty(dir) }).toEqual({ ...before, dirty: '' });
  });

  it('runs the core validation and promotion replay on the prepared event', async () => {
    const bad = await prepare(ctx, request(bob, 'bob', {
      build: () => ({ events: [{ type: 'edit', payload: { spec_id: 'ex.ex1000/high/vref.nope/ta25', base_version: 1, record: REC0 } }], summary: 'edit' }),
    }));
    expect(bad).toMatchObject({ ok: false, error: 'rejected' });
    expect(bad.validation.errors.join()).toMatch(/does not exist/);
    expect(bad.validation.errors.join()).not.toMatch(/identity/); // the prepared event passed the identity check and was replayed
    expect(ctx.pending.size).toBe(0);
  });

  it('rejects an unknown key, a revoked key and an operator that is not the key owner', async () => {
    const stranger = signerOf(generateKeyPairSync('ed25519').privateKey);
    expect(await prepare(ctx, request(bob, 'bob', { key_id: stranger.key_id }))).toMatchObject({ ok: false, error: 'unknown_key' });
    expect(await prepare(ctx, request(carol, 'bob'))).toMatchObject({ ok: false, error: 'invalid_request' }); // attestation says carol, key is bob's
    setOperators({ bob: { revoked_at: '2026-12-01T00:00:00.000Z' } });
    expect(await prepare(ctx, request(bob))).toMatchObject({ ok: false, error: 'key_revoked' });
    expect(ctx.pending.size).toBe(0);
  });

  it('refuses a key listed in service_keys with service_key and stores nothing (#49)', async () => {
    setServiceKeys(['svc']);
    expect(loadStore(dir).registry.serviceKeys.has(keyIdFor('svc'))).toBe(true);
    const before = storeState();
    const r = await prepare(ctx, request(svc));
    expect(r).toMatchObject({ ok: false, error: 'service_key', retryable: false });
    expect(r.validation.errors.join()).toMatch(/service key/);
    expect(ctx.pending.size).toBe(0);
    expect(storeState()).toEqual(before);
    // the same key, not listed, prepares: the refusal is the service-key listing alone
    setServiceKeys([]);
    expect(await prepare(ctx, request(svc))).toMatchObject({ ok: true, effect: 'prepared' });
  });

  it('needs both declarations and a matching run_id', async () => {
    const r = await prepare(ctx, request(bob, 'bob', { declaration: { facts_only: true, no_distributor_data: false } }));
    expect(r).toMatchObject({ ok: false, error: 'invalid_request' });
    expect(r.validation.errors[0]).toMatch(/declaration/);
    expect(await prepare(ctx, request(bob, 'bob', { run_id: 'other' }))).toMatchObject({ ok: false, error: 'invalid_request' });
  });
});

describe('submit', () => {
  it('stores a valid prepare and signature as one signed event that validates clean', async () => {
    const c0 = commitCount(dir);
    const p = await prepared(bob);
    const r = await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob', p.signing_text) });
    expect(r).toMatchObject({ ok: true, effect: 'applied', audit_id: p.event.seq, state_after: 'extracted', disputed: true });
    const s = loadStore(dir);
    const e = s.events.at(-1)!;
    expect(e).toMatchObject({ ...p.event, signature: sign('bob', p.signing_text) });
    expect(verifyIdentity(e, s.registry)).toEqual({ kind: 'signed', operator_id: 'bob', key_id: keyIdFor('bob') });
    expect(verifyChain(s.events)).toEqual([]);
    expect(errorsOf()).toEqual([]);
    expect(commitCount(dir)).toBe(c0 + 1);
    expect(dirty(dir)).toBe('');
    // the same key prepares again: its stored event still verifies while the next one is checked
    const next = await prepare(ctx, request(bob, 'bob', { build: disputePlan('license_concern') }));
    expect(next).toMatchObject({ ok: true, effect: 'prepared', validation: { errors: [] } });
  });

  it('rejects the wrong key', async () => {
    const p = await prepared(bob);
    const lines = auditLines(dir);
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: keyIdFor('carol'), signature: sign('carol', p.signing_text) })).toMatchObject({ ok: false, error: 'wrong_key' });
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('carol', p.signing_text) })).toMatchObject({ ok: false, error: 'bad_signature' });
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob#2', p.signing_text) })).toMatchObject({ ok: false, error: 'bad_signature' }); // the same operator's other key
    expect(auditLines(dir)).toBe(lines);
  });

  it('rejects a signature over altered bytes', async () => {
    const p = await prepared(bob);
    const lines = auditLines(dir);
    const altered = signingText({ ...p.event, payload: { ...p.event.payload, reason: 'wrong_value' } });
    const shifted = signingText({ ...p.event, seq: p.event.seq + 1 });
    for (const text of [altered, shifted, p.signing_text + ' ']) {
      expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob', text) })).toMatchObject({ ok: false, error: 'bad_signature' });
    }
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: 'not base64!' })).toMatchObject({ ok: false, error: 'bad_signature' });
    expect(auditLines(dir)).toBe(lines);
    // a failed signature does not use up the prepare_id
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob', p.signing_text) })).toMatchObject({ ok: true, effect: 'applied' });
  });

  it('rejects an expired prepare id', async () => {
    const p = await prepared(bob);
    clock = T0 + 60_000;
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob', p.signing_text) })).toMatchObject({ ok: false, error: 'prepare_expired', retryable: true });
    clock = T0 + 3 * 60_000; // long gone: unknown
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob', p.signing_text) })).toMatchObject({ ok: false, error: 'prepare_unknown' });
    expect(await submit(ctx, { prepare_id: 'f'.repeat(32), key_id: p.key_id, signature: sign('bob', p.signing_text) })).toMatchObject({ ok: false, error: 'prepare_unknown' });
  });

  it('rejects a reused prepare id and writes one event only', async () => {
    const p = await prepared(bob);
    const lines = auditLines(dir);
    const s = { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob', p.signing_text) };
    expect(await submit(ctx, s)).toMatchObject({ ok: true });
    expect(await submit(ctx, s)).toMatchObject({ ok: false, error: 'prepare_reused' });
    expect(auditLines(dir)).toBe(lines + 1);
  });

  it('returns chain_moved with a freshly prepared event when another write took the seq, and writes nothing', async () => {
    const pb = await prepared(bob);
    const pc = await prepared(carol);
    expect(pc.event.seq).toBe(pb.event.seq); // both prepared on the same head
    expect(await submit(ctx, { prepare_id: pc.prepare_id, key_id: pc.key_id, signature: sign('carol', pc.signing_text) })).toMatchObject({ ok: true });
    const lines = auditLines(dir);
    const commits = commitCount(dir);
    const moved: any = await submit(ctx, { prepare_id: pb.prepare_id, key_id: pb.key_id, signature: sign('bob', pb.signing_text) });
    expect(moved).toMatchObject({ ok: false, error: 'chain_moved', retryable: true, prepared: { ok: true, effect: 'prepared' } });
    expect({ lines: auditLines(dir), commits: commitCount(dir), dirty: dirty(dir) }).toEqual({ lines, commits, dirty: '' });
    const fresh: PreparedResult = moved.prepared;
    expect(fresh.prepare_id).not.toBe(pb.prepare_id);
    expect(fresh.event).toMatchObject({ seq: pb.event.seq + 1, prev_hash: loadStore(dir).events.at(-1)!.hash, idempotency_key: pb.event.idempotency_key });
    // the old prepare is used up; the contributor re-signs the fresh one
    expect(await submit(ctx, { prepare_id: pb.prepare_id, key_id: pb.key_id, signature: sign('bob', pb.signing_text) })).toMatchObject({ error: 'prepare_reused' });
    expect(await submit(ctx, { prepare_id: fresh.prepare_id, key_id: fresh.key_id, signature: sign('bob', fresh.signing_text) })).toMatchObject({ ok: true, audit_id: pb.event.seq + 1 });
    expect(errorsOf()).toEqual([]);
  });

  it('rejects a key revoked after the prepare', async () => {
    const p = await prepared(bob);
    setOperators({ bob: { revoked_at: new Date(T0 + 1000).toISOString() } });
    clock = T0 + 2000;
    const lines = auditLines(dir);
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob', p.signing_text) })).toMatchObject({ ok: false, error: 'key_revoked' });
    expect(auditLines(dir)).toBe(lines);
  });

  it('refuses at submit a key listed in service_keys after the prepare, and stores nothing (#49)', async () => {
    const p = await prepared(svc);
    setServiceKeys(['svc']);
    const before = storeState();
    const r = await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('svc', p.signing_text) });
    expect(r).toMatchObject({ ok: false, error: 'service_key' });
    expect(storeState()).toEqual(before);
    expect(loadStore(dir).events.some((e) => e.key_id === keyIdFor('svc'))).toBe(false);
  });

  it('rejects a key that is no longer enrolled', async () => {
    const p = await prepared(bob);
    writeFileSync(path.join(dir, 'config/operators.json'), JSON.stringify({ operators: operatorEntries(['seed', 'carol']) }, null, 2) + '\n');
    sh(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-am', 'drop bob');
    expect(await submit(ctx, { prepare_id: p.prepare_id, key_id: p.key_id, signature: sign('bob', p.signing_text) })).toMatchObject({ ok: false, error: 'unknown_key' });
  });
});

describe('idempotency', () => {
  it('hands out the same prepare for the same idempotency key, then the original result once stored', async () => {
    const req = request(bob, 'bob', { idempotency_key: 'same-key' });
    const p1 = (await prepare(ctx, req)) as PreparedResult;
    const p2 = (await prepare(ctx, req)) as PreparedResult;
    expect(p2.prepare_id).toBe(p1.prepare_id);
    const done = await submit(ctx, { prepare_id: p1.prepare_id, key_id: p1.key_id, signature: sign('bob', p1.signing_text) });
    const lines = auditLines(dir);
    const again = await prepare(ctx, req);
    expect(again).toMatchObject({ ...done, idempotent_replay: true });
    expect(auditLines(dir)).toBe(lines);
    // and after a restart, from the log
    const restarted = hostedCtx({ root: dir, store: new GitStore(dir), now: () => clock });
    expect(await prepare(restarted, req)).toMatchObject({ ok: true, effect: 'applied', audit_id: p1.event.seq, idempotent_replay: true });
  });
});

describe('the service never holds a contributor private key', () => {
  it('no module in src/service reads a key file or loads a private key', () => {
    const svc = fileURLToPath(new URL('../src/service', import.meta.url));
    const files = readdirSync(svc).filter((f) => f.endsWith('.ts'));
    expect(files).toEqual(expect.arrayContaining(['prepare.ts', 'submit.ts']));
    const forbidden = /loadSignerFile|defaultKeyFile|DATUMLEAF_KEY_FILE|keyFile|operator\.key|createPrivateKey|PRIVATE KEY|pkcs8|private_key|privateKeyPem/;
    for (const f of files) expect(readFileSync(path.join(svc, f), 'utf8'), f).not.toMatch(forbidden);
  });
});
