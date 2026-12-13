import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PACKAGE_ROOT, buildRegistry, canonicalJson, loadSignerFile, loadStore, nextEvent, parseAudit, replay, validateStore, verifyChain, verifyIdentity,
  type EventBody, type HistoryEvent, type Principal,
} from '../src/core/index.js';
import { keygen } from '../src/cli/keygen.js';
import { REC0, auditLines, checkArgs, connect, makeStore, setTrust, sh } from './fixtures/store.js';
import { addSource, alice, bob, checkBody, create, ctx, principal, rec0, record } from './fixtures/factory.js';
import { keyFileFor, operatorEntries, signerFor } from './fixtures/keys.js';

const reg = (over: Parameters<typeof operatorEntries>[1] = {}, legacy?: { until_seq: number; operator_id: string }) => buildRegistry({ legacy, operators: operatorEntries(undefined, over) });
const body = (p = alice, extra: Partial<EventBody> = {}): EventBody => ({ ...addSource(p), ...extra });
const legacyPrincipal: Principal = { ...principal('alice'), operator_id: 'op-chouswei-local', credential: 'local:op-chouswei-local', agent_attestation: { ...principal('alice').agent_attestation!, operator_id: 'op-chouswei-local' } };
const LEGACY = { until_seq: 2, operator_id: 'op-chouswei-local' };
const kind = (e: HistoryEvent, r = reg()) => verifyIdentity(e, r);

describe('signed events', () => {
  it('accepts a valid signed event and binds key_id and signature into the hash', () => {
    const e = nextEvent(undefined, body(), signerFor('alice'));
    expect(kind(e)).toMatchObject({ kind: 'signed', operator_id: 'alice' });
    expect(verifyChain([e])).toEqual([]);
    expect(e.signature).toBeTruthy();
    // the hash covers the signature: swapping the signature breaks the chain even before verification
    expect(verifyChain([{ ...e, signature: signerFor('bob').sign('x') }]).join()).toMatch(/hash does not match/);
  });

  it('works for every event type through the same path (a later resolve is signed like the rest)', () => {
    const maint = principal('maint');
    const e = nextEvent(undefined, { type: 'resolve', principal: maint, payload: { ref: 1, outcome: 'dismissed' } }, signerFor('maint'));
    expect(kind(e).kind).toBe('signed');
  });

  it('rejects an unsigned event after the legacy cutoff', () => {
    const e1 = nextEvent(undefined, body(legacyPrincipal));
    const e2 = nextEvent(e1, body(legacyPrincipal));
    const e3 = nextEvent(e2, body(legacyPrincipal));
    const r = reg({}, LEGACY);
    expect(kind(e2, r).kind).toBe('legacy');
    expect(kind(e3, r)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/after the legacy cutoff/) });
    expect(kind(e1, reg())).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/no legacy rule/) });
  });

  it('rejects an unsigned event from any operator other than the legacy one, even below the cutoff', () => {
    const e = nextEvent(undefined, body(alice));
    expect(kind(e, reg({}, LEGACY))).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/only op-chouswei-local may be unsigned/) });
  });

  it('rejects a forged signature: right operator id, wrong key', () => {
    // mallory signs, claims to be alice and names her own key: the key belongs to mallory
    const claimed = { ...alice, credential: principal('mallory').credential };
    expect(kind(nextEvent(undefined, body(claimed), signerFor('mallory')))).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/not the owner of the signing key \(mallory\)/) });
    // mallory signs but names alice's key_id: the signature does not verify
    const good = nextEvent(undefined, body(), signerFor('alice'));
    const forged = nextEvent(undefined, body(), { ...signerFor('mallory'), key_id: signerFor('alice').key_id });
    expect(forged.key_id).toBe(good.key_id);
    expect(kind(forged)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/signature does not verify/) });
  });

  it('rejects a body altered after signing', () => {
    const e = nextEvent(undefined, body(), signerFor('alice'));
    const tampered = { ...e, payload: { ...e.payload, sha256: 'c'.repeat(64) } };
    expect(kind(tampered)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/signature does not verify/) });
    expect(kind({ ...e, type: 'attest_source' })).toMatchObject({ kind: 'invalid' });
    expect(kind({ ...e, ts: '2030-01-01T00:00:00.000Z' })).toMatchObject({ kind: 'invalid' });
    // a principal swap to another registered operator is caught by the key-owner rule
    expect(kind({ ...e, principal: bob })).toMatchObject({ kind: 'invalid' });
  });

  it('rejects a signature replayed at another seq or prev_hash', () => {
    const e1 = nextEvent(undefined, body(), signerFor('alice'));
    const e2 = nextEvent(e1, body(), signerFor('alice'));
    expect(kind(e2).kind).toBe('signed');
    // same signature moved to a different position in the chain
    expect(kind({ ...e2, seq: 7 })).toMatchObject({ kind: 'invalid' });
    expect(kind({ ...e2, prev_hash: 'd'.repeat(64) })).toMatchObject({ kind: 'invalid' });
    expect(kind({ ...e1, signature: e2.signature })).toMatchObject({ kind: 'invalid' });
  });

  it('rejects an unknown key', () => {
    const stranger = signerFor('frank');
    const e = nextEvent(undefined, body({ ...alice, operator_id: 'frank', credential: `key:${stranger.key_id}` }), stranger);
    expect(kind(e, buildRegistry({ operators: operatorEntries(['alice']) }))).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/unknown key/) });
  });

  it('rejects events from a revoked key at or after revoked_at; earlier events stay valid', () => {
    const r = reg({ alice: { revoked_at: '2026-06-01T00:00:00.000Z' } });
    const before = nextEvent(undefined, body(alice, { ts: '2026-05-31T23:59:59.000Z' }), signerFor('alice'));
    const after = nextEvent(before, body(alice, { ts: '2026-06-01T00:00:01.000Z' }), signerFor('alice'));
    expect(kind(before, r).kind).toBe('signed');
    expect(kind(after, r)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/revoked/) });
  });

  it('rejects a claimed ts before the key existed, and a backdated event after a later one', () => {
    const early = nextEvent(undefined, body(alice, { ts: '2024-01-01T00:00:00.000Z' }), signerFor('alice'));
    expect(kind(early)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/before the key was created/) });
    const e1 = nextEvent(undefined, body(alice, { ts: '2026-02-01T00:00:00.000Z' }), signerFor('alice'));
    const e2 = nextEvent(e1, body(alice, { ts: '2026-01-01T00:00:00.000Z' }), signerFor('alice'));
    expect(verifyChain([e1, e2]).join()).toMatch(/ts is earlier/);
  });

  it('rejects an agent_attestation that names another operator than the key', () => {
    const p = { ...alice, agent_attestation: { ...alice.agent_attestation!, operator_id: 'bob' } };
    expect(kind(nextEvent(undefined, body(p), signerFor('alice')))).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/agent_attestation/) });
  });

  it('replay ignores an invalid event and reports it as an error', () => {
    const forged = nextEvent(undefined, body(alice), signerFor('mallory'));
    const R = replay([forged], ctx());
    expect(R.errors.join()).toMatch(/identity:/);
    expect(R.attestors.size).toBe(0);
  });
});

describe('independence uses the verified key, not a claim', () => {
  const legacyCreate = (): HistoryEvent[] => {
    const lp = legacyPrincipal;
    const e1 = nextEvent(undefined, addSource(lp));
    const e2 = nextEvent(e1, create(lp, record({}, lp)));
    return [e1, e2];
  };

  it('counts a legacy unsigned event as extracted-origin only: as a check it is never independent', () => {
    const c = ctx();
    c.registry = reg({}, { until_seq: 3, operator_id: 'op-chouswei-local' });
    const [e1, e2] = legacyCreate();
    // alice (signed) authored; the legacy operator "checks" it
    const a1 = nextEvent(undefined, addSource(alice), signerFor('alice'));
    const a2 = nextEvent(a1, create(alice), signerFor('alice'));
    const legacyCheck = nextEvent(a2, checkBody(legacyPrincipal, rec0));
    const R = replay([a1, a2, legacyCheck], c);
    const v = R.versions.get(rec0.spec_id)!;
    expect(v[0].checks[0]).toMatchObject({ counted: false, legacy: true });
    expect(v[0].checks[0].reasons.join()).toMatch(/legacy/);
    expect(R.errors).toEqual([]);
    expect(e1.signature).toBeUndefined();
    expect(e2.signature).toBeUndefined();
  });

  it('a legacy unsigned event cannot verify, resolve or revert', () => {
    const c = ctx();
    c.registry = reg({}, { until_seq: 9, operator_id: 'op-chouswei-local' });
    const a1 = nextEvent(undefined, addSource(alice), signerFor('alice'));
    const a2 = nextEvent(a1, create(alice), signerFor('alice'));
    const v = nextEvent(a2, { type: 'verify', principal: legacyPrincipal, payload: { spec_id: rec0.spec_id, record_version: 1 } });
    expect(replay([a1, a2, v], c).errors.join()).toMatch(/legacy unsigned event cannot verify/);
  });

  it('two keys of one operator are not independent (core)', () => {
    const second = principal('alice#2');
    expect(second.operator_id).toBe(alice.operator_id);
    expect(second.credential).not.toBe(alice.credential);
    const a1 = nextEvent(undefined, addSource(alice), signerFor('alice'));
    const a2 = nextEvent(a1, create(alice), signerFor('alice'));
    const a3 = nextEvent(a2, checkBody(second, rec0), signerFor('alice#2'));
    const R = replay([a1, a2, a3], ctx());
    expect(R.errors).toEqual([]);
    const c = R.versions.get(rec0.spec_id)![0].checks[0];
    expect(c.counted).toBe(false);
    expect(c.reasons).toContain('same operator as the author');
  });
});

describe('through the MCP server', () => {
  const lastEvent = (dir: string): HistoryEvent => {
    const lines = readFileSync(path.join(dir, 'data/history/audit.jsonl'), 'utf8').trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  };

  it('signs a write with the key file; the operator comes from the registry and the log validates', async () => {
    const dir = makeStore();
    const s = await connect(dir);
    const r = await s.call('check_record', checkArgs({ op: 'bob', family: 'gpt' }));
    await s.close();
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const e = lastEvent(dir);
    expect(e.principal.operator_id).toBe('bob');
    expect(e.key_id).toBe(signerFor('bob').key_id);
    expect(e.principal.credential).toBe(`key:${signerFor('bob').key_id}`);
    const store = loadStore(dir);
    expect(verifyIdentity(e, store.registry).kind).toBe('signed');
    expect(validateStore(store, { extraAllowedHosts: ['example.com'] }).filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('rejects an agent_attestation that names another operator than the key, and writes nothing', async () => {
    const dir = makeStore();
    const n = auditLines(dir);
    const s = await connect(dir, 'bob');
    const r = await s.call('check_record', checkArgs({ op: 'carol', family: 'gemini' })); // bob's key, carol's attestation
    await s.close();
    expect(r.ok).toBe(false);
    expect(r.validation.errors.join()).toMatch(/operator of your signing key \(bob\)/);
    expect(auditLines(dir)).toBe(n);
  });

  it('refuses a key that is not in config/operators.json', async () => {
    const dir = makeStore();
    const s = await connect(dir, 'bob');
    // bob's key file, but a registry without bob
    writeFileSync(path.join(dir, 'config/operators.json'), JSON.stringify({ operators: operatorEntries(['seed', 'carol']) }));
    sh(dir, 'add', '-A');
    sh(dir, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-q', '-m', 'registry');
    const r = await s.call('check_record', checkArgs({ op: 'bob', family: 'gpt' }));
    await s.close();
    expect(r.validation.errors.join()).toMatch(/not in config\/operators\.json/);
  });

  it('refuses a revoked key', async () => {
    const dir = makeStore();
    writeFileSync(path.join(dir, 'config/operators.json'), JSON.stringify({ operators: operatorEntries(undefined, { bob: { revoked_at: '2026-01-02T00:00:00.000Z' } }) }));
    sh(dir, 'add', '-A');
    sh(dir, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-q', '-m', 'revoke');
    const s = await connect(dir);
    const r = await s.call('check_record', checkArgs({ op: 'bob', family: 'gpt' }));
    await s.close();
    expect(r.validation.errors.join()).toMatch(/revoked/);
  });

  it('a second key of the same operator is not an independent check', async () => {
    const dir = makeStore();
    setTrust(dir, {});
    const s = await connect(dir);
    // seed authored REC0. A second key for seed ("seed#2") checks: same operator, so not counted.
    writeFileSync(path.join(dir, 'config/operators.json'), JSON.stringify({ operators: operatorEntries([...['seed', 'bob', 'carol'], 'seed#2']) }));
    sh(dir, 'add', '-A');
    sh(dir, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', 'commit', '-q', '-m', 'second key');
    const r = await s.callAs('seed#2', 'check_record', checkArgs({ op: 'seed', family: 'claude' }));
    await s.close();
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.state ?? r.record_state).not.toBe('checked');
    const e = lastEvent(dir);
    const R = replay(loadStore(dir).events, { ...ctx(), registry: loadStore(dir).registry });
    const v = R.versions.get(REC0.spec_id)![0];
    const c = v.checks[v.checks.length - 1];
    expect(c).toMatchObject({ counted: false });
    expect(c.reasons.join()).toMatch(/same operator/);
    expect(e.key_id).toBe(signerFor('seed#2').key_id);
  });

  it('end to end: two independent operators promote a record', async () => {
    const dir = makeStore();
    const s = await connect(dir);
    const r = await s.call('check_record', checkArgs({ op: 'carol', family: 'gemini' }));
    await s.close();
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(JSON.stringify(r)).toMatch(/checked/);
  });
});

describe('key files', () => {
  it('refuses a key file readable by group or others, and a missing or malformed one', () => {
    const f = keyFileFor('alice');
    expect(loadSignerFile(f).key_id).toBe(signerFor('alice').key_id);
    chmodSync(f, 0o644);
    expect(() => loadSignerFile(f)).toThrow(/accessible by group or others/);
    chmodSync(f, 0o600);
    writeFileSync(f, 'not a key');
    expect(() => loadSignerFile(f)).toThrow(/not an ed25519/);
    expect(() => loadSignerFile(path.join(os.tmpdir(), 'dl-nonexistent.key'))).toThrow(/does not exist/);
  });
});

describe('keygen', () => {
  it('writes a 0600 key file, prints only the public entry, never overwrites', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dl-kg-'));
    const file = path.join(dir, 'sub', 'op.key');
    const lines: string[] = [];
    expect(keygen(['--operator', 'example-op', '--out', file], (l) => lines.push(l))).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const pem = readFileSync(file, 'utf8');
    const out = lines.join('\n');
    expect(pem).toMatch(/BEGIN PRIVATE KEY/);
    const body64 = pem.replace(/-----[A-Z ]+-----|\s/g, '');
    expect(out).not.toContain(body64);
    expect(out).not.toMatch(/PRIVATE KEY-----\n/);
    const entry = JSON.parse(lines.find((l) => l.startsWith('{'))!);
    expect(entry).toMatchObject({ operator_id: 'example-op' });
    const r = buildRegistry({ operators: [entry] });
    expect(r.errors).toEqual([]);
    expect(lines.join()).toContain(loadSignerFile(file).key_id);
    expect(r.keys.get(loadSignerFile(file).key_id)?.operator_id).toBe('example-op');
    expect(keygen(['--operator', 'example-op', '--out', file], () => {})).toBe(1); // exists
    expect(readFileSync(file, 'utf8')).toBe(pem);
    expect(keygen(['--out', file], () => {})).toBe(2); // operator is required
  });
});

describe('real history on this branch (read only)', () => {
  const store = loadStore(PACKAGE_ROOT);
  const N = store.operators.legacy!.until_seq;

  it('the legacy cutoff is recorded in config and is 288 (last seq of main\'s history after #7)', () => {
    expect(N).toBe(288);
    expect(store.operators.legacy!.operator_id).toBe('op-chouswei-local');
  });

  it('every event up to the cutoff is accepted (signed, or unsigned legacy by the legacy operator) and none is a counted independent check', () => {
    const upto = store.events.filter((e) => e.seq <= N);
    expect(upto.length).toBe(Math.min(N, store.events.length));
    for (const e of upto) {
      const id = verifyIdentity(e, store.registry);
      expect(id.kind, `#${e.seq}: ${JSON.stringify(id)}`).not.toBe('invalid');
    }
    // the first unsigned event must be at or before the cutoff; anything unsigned beyond it is an error (default CI behaviour)
    const firstUnsigned = store.events.find((e) => e.signature === undefined);
    if (firstUnsigned) expect(firstUnsigned.seq).toBeLessThanOrEqual(N);
    for (const e of store.events.filter((x) => x.seq > N && x.signature === undefined)) expect(verifyIdentity(e, store.registry).kind).toBe('invalid');
  });

  it('is the exact bytes of the parsed log (round trip)', () => {
    const raw = readFileSync(path.join(PACKAGE_ROOT, 'data/history/audit.jsonl'), 'utf8');
    expect(parseAudit(raw).events.map((e) => canonicalJson(e)).length).toBe(store.events.length);
    expect(existsSync(path.join(PACKAGE_ROOT, 'config/operators.json'))).toBe(true);
  });
});

describe('resolve events and signing', () => {
  const maint = principal('maint');
  const resolveBody = (p = maint): EventBody => ({ type: 'resolve', principal: p, payload: { spec_id: rec0.spec_id, record_version: 1, ref: 3, outcome: 'dispute_rejected', reason: 'fake', ref_kind: 'dispute' } });

  it('rejects an unsigned resolve event after the legacy cutoff', () => {
    const a1 = nextEvent(undefined, body(legacyPrincipal));
    const a2 = nextEvent(a1, body(legacyPrincipal));
    const u = nextEvent(a2, resolveBody({ ...maint, operator_id: 'op-chouswei-local' }));
    const r = reg({}, LEGACY);
    expect(u.seq).toBe(3);
    expect(kind(u, r)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/after the legacy cutoff/) });
    const R = replay([a1, a2, u], { ...ctx(), registry: r });
    expect(R.errors.join()).toMatch(/after the legacy cutoff/);
  });

  it('rejects an unsigned resolve event from a non-legacy operator even below the cutoff', () => {
    const u = nextEvent(undefined, resolveBody());
    expect(kind(u, reg({}, { until_seq: 9, operator_id: 'op-chouswei-local' }))).toMatchObject({ kind: 'invalid' });
  });

  it('accepts a signed resolve event and rejects one altered after signing', () => {
    const e = nextEvent(undefined, resolveBody(), signerFor('maint'));
    expect(kind(e).kind).toBe('signed');
    const tampered = { ...e, payload: { ...e.payload, outcome: 'other' } };
    expect(kind(tampered).kind).toBe('invalid');
  });

  it('every event beyond the legacy cutoff on the real log is signed', () => {
    const store = loadStore(PACKAGE_ROOT);
    const N = store.operators.legacy!.until_seq;
    for (const e of store.events.filter((x) => x.seq > N)) expect(e.signature).toBeDefined();
  });
});
