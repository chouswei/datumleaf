// Service events (#12): snapshot_marker and rebuild_marker, signed only by a key in service_keys. Fixture keys only.
import { describe, expect, it } from 'vitest';
import {
  PACKAGE_ROOT, buildRegistry, loadStore, nextEvent, replay, schemaErrors, validateStore, verifyIdentity, versionDisputed, versionState,
  type EventBody, type HistoryEvent, type Principal, type ReplayContext,
} from '../src/core/index.js';
import { addSource, alice, bob, carol, chain, checkBody, create, ctx, edit, rec0 } from './fixtures/factory.js';
import { keyIdFor, operatorEntries, signerFor } from './fixtures/keys.js';

const svc: Principal = { operator_id: 'svc', credential: `key:${keyIdFor('svc')}`, run_id: 'snapshot-2026-12-15' };
const COMMIT = '1'.repeat(40);
const snapshot = (p: Principal = svc, payload: Record<string, unknown> = { snapshot_commit: COMMIT, last_seq: 1, last_hash: 'c'.repeat(64), parts: 1 }): EventBody => ({ type: 'snapshot_marker', principal: p, payload });
const rebuild = (p: Principal = svc, over: Record<string, unknown> = {}): EventBody => ({
  type: 'rebuild_marker', principal: p, payload: { part_id: 'ex.ex1000', from_snapshot_commit: COMMIT, replayed_from_seq: 2, replayed_to_seq: 2, reason: 'session expired', ...over },
});

/** the test registry, with svc's key listed as the one service key */
const serviceRegistry = (legacy?: { until_seq: number; operator_id: string }) => buildRegistry({ legacy, operators: operatorEntries(), service_keys: [keyIdFor('svc')] });
const serviceCtx = (): ReplayContext => ({ ...ctx(), registry: serviceRegistry() });

describe('service events: who may sign', () => {
  it('accepts a service event signed by a listed service key', () => {
    const e = nextEvent(undefined, snapshot(), signerFor('svc'));
    expect(verifyIdentity(e, serviceRegistry())).toMatchObject({ kind: 'signed', operator_id: 'svc' });
  });

  it('rejects the same event signed by a contributor key', () => {
    const asAlice = { ...snapshot(alice) };
    const e = nextEvent(undefined, asAlice, signerFor('alice'));
    expect(verifyIdentity(e, serviceRegistry())).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/must be signed by a key listed in service_keys/) });
    // svc's key is a contributor key too when it is not listed
    const unlisted = nextEvent(undefined, snapshot(), signerFor('svc'));
    expect(verifyIdentity(unlisted, buildRegistry({ operators: operatorEntries() }))).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/contributor key/) });
  });

  it('rejects a service key signing a contributor event (edit, and any other)', () => {
    const [c, ed] = chain([create(alice), edit(alice, rec0, 1)]);
    const svcEdit = nextEvent(c, { ...edit(alice, rec0, 1), principal: svc }, signerFor('svc'));
    expect(verifyIdentity(ed, serviceRegistry()).kind).toBe('signed');
    expect(verifyIdentity(svcEdit, serviceRegistry())).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/signs only service events.*not edit/) });
    const svcSource = nextEvent(undefined, addSource(svc), signerFor('svc'));
    expect(verifyIdentity(svcSource, serviceRegistry())).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/not add_source/) });
  });

  it('rejects an unsigned service event, even inside the legacy range', () => {
    const legacyOp: Principal = { ...svc, operator_id: 'op-chouswei-local', credential: 'local:op-chouswei-local' };
    const e = nextEvent(undefined, snapshot(legacyOp));
    const r = serviceRegistry({ until_seq: 288, operator_id: 'op-chouswei-local' });
    expect(verifyIdentity(e, r)).toMatchObject({ kind: 'invalid', error: expect.stringMatching(/must be signed by a service key; it is never legacy/) });
    // a legacy-shaped contributor event at the same seq is still accepted
    expect(verifyIdentity(nextEvent(undefined, addSource(legacyOp)), r).kind).toBe('legacy');
  });

  it('reports a service_keys entry that names no registered key, or names one twice', () => {
    expect(buildRegistry({ operators: operatorEntries(['alice']), service_keys: [keyIdFor('svc')] }).errors.join()).toMatch(/service_keys\[0\].*is not a key in operators/);
    expect(buildRegistry({ operators: operatorEntries(), service_keys: [keyIdFor('svc'), keyIdFor('svc')] }).errors.join()).toMatch(/service_keys\[1\]: listed twice/);
    expect(serviceRegistry().errors).toEqual([]);
  });
});

describe('service events: replay', () => {
  const contributor = [addSource(alice), addSource(bob), create(alice), checkBody(bob, rec0), checkBody(carol, rec0, { mode: 'mismatch' })];
  const view = (events: HistoryEvent[], c: ReplayContext) => {
    const R = replay(events, c);
    const v = R.versions.get(rec0.spec_id)!;
    return { R, summary: v.map((x) => ({ version: x.version, state: versionState(x), disputed: versionDisputed(x), checks: x.checks.map((k) => [k.verdict, k.counted, k.resolved]) })) };
  };

  it('leaves every replayed state, the overlay and the checks unchanged', () => {
    const plain = view(chain(contributor), serviceCtx());
    const marked = chain([contributor[0], snapshot(), ...contributor.slice(1, 3), rebuild(svc, { replayed_from_seq: 2, replayed_to_seq: 3 }), ...contributor.slice(3), snapshot(svc, { snapshot_commit: COMMIT, last_seq: 6, last_hash: 'd'.repeat(64), parts: 1 })]);
    const withMarkers = view(marked, serviceCtx());
    expect(withMarkers.R.errors).toEqual([]);
    expect(withMarkers.summary).toEqual(plain.summary);
    expect(plain.summary.at(-1)).toMatchObject({ disputed: true }); // the case covers the overlay, not only the state
  });

  it('gives a contributor-signed service event no effect and reports it', () => {
    const events = chain([...contributor, snapshot(alice, { snapshot_commit: COMMIT, last_seq: 5, last_hash: 'c'.repeat(64), parts: 1 })]);
    const r = view(events, serviceCtx());
    expect(r.R.errors.join()).toMatch(/audit #6 \(snapshot_marker\): identity: a service event/);
    expect(r.summary).toEqual(view(chain(contributor), serviceCtx()).summary);
  });

  it('reports markers that point forward in the chain', () => {
    const R = replay(chain([addSource(alice), snapshot(svc, { snapshot_commit: COMMIT, last_seq: 2, last_hash: 'c'.repeat(64), parts: 0 }), rebuild(svc, { replayed_from_seq: 2, replayed_to_seq: 3 })]), serviceCtx());
    expect(R.errors).toEqual([
      expect.stringMatching(/audit #2 \(snapshot_marker\): payload.last_seq must be an earlier seq/),
      expect.stringMatching(/audit #3 \(rebuild_marker\): payload needs/),
    ]);
    // an empty replay (from = to + 1) is a valid rebuild
    expect(replay(chain([addSource(alice), rebuild(svc, { replayed_from_seq: 2, replayed_to_seq: 1 })]), serviceCtx()).errors).toEqual([]);
  });
});

describe('service events: schema', () => {
  const ev = (body: EventBody) => nextEvent(undefined, body, signerFor('svc'));

  it('accepts the two payload shapes', () => {
    expect(schemaErrors('event', ev(snapshot()))).toEqual([]);
    expect(schemaErrors('event', ev(rebuild()))).toEqual([]);
    expect(schemaErrors('event', ev(snapshot(svc, { snapshot_commit: 'e'.repeat(64), last_seq: 0, last_hash: 'c'.repeat(64), parts: 0 })))).toEqual([]);
  });

  it('rejects an unknown or incomplete service payload', () => {
    expect(schemaErrors('event', ev(snapshot(svc, { snapshot_commit: COMMIT, last_seq: 1, last_hash: 'c'.repeat(64), parts: 1, note: 'x' }))).join()).toMatch(/additional properties \(note\)/);
    expect(schemaErrors('event', ev(snapshot(svc, { snapshot_commit: COMMIT, last_seq: 1, parts: 1 }))).join()).toMatch(/last_hash/);
    expect(schemaErrors('event', ev(snapshot(svc, { snapshot_commit: 'main', last_seq: 1, last_hash: 'c'.repeat(64), parts: 1 }))).join()).toMatch(/snapshot_commit/);
    expect(schemaErrors('event', ev(rebuild(svc, { part_id: 'EX 1000' }))).join()).toMatch(/part_id/);
    expect(schemaErrors('event', ev(rebuild(svc, { reason: '' }))).join()).toMatch(/reason/);
    expect(schemaErrors('event', ev({ ...rebuild(), payload: { part_id: 'ex.ex1000' } })).length).toBeGreaterThan(0);
  });

  it('leaves contributor payloads as they were (schema checks only the service shapes)', () => {
    expect(schemaErrors('event', nextEvent(undefined, addSource(alice), signerFor('alice')))).toEqual([]);
  });

  it('accepts service_keys in config/operators.json; the repo lists none yet, so repo data is unchanged', () => {
    const store = loadStore(PACKAGE_ROOT);
    expect(store.operators.service_keys).toEqual([]);
    expect(store.registry.serviceKeys.size).toBe(0);
    expect(schemaErrors('operators', { ...store.operators, service_keys: [keyIdFor('svc')] })).toEqual([]);
    expect(schemaErrors('operators', { ...store.operators, service_keys: ['not-a-key-id'] }).length).toBeGreaterThan(0);
    expect(validateStore(store).filter((i) => i.severity === 'error')).toEqual([]);
  });
});
