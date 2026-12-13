import { describe, expect, it } from 'vitest';
import { evaluateVerify, openItems, replay, versionState, type Principal } from '../src/core/index.js';
import { addSource, alice, bob, carol, chain, checkBody, create, ctx, dave, edit, principal, rec0, record, run, verify } from './fixtures/factory.js';

const attestTwice = [addSource(alice), addSource(bob)]; // hash consensus
const resolve = (p: Principal, ref: number) => ({ type: 'resolve' as const, principal: p, payload: { ref, outcome: 'dismissed' } });
const expectOverlay = (r: ReturnType<typeof run>) => {
  expect(r.state).toBe('extracted'); // the evidence state is kept and reported separately
  expect(r.disputed).toBe(true);
};
const dispute = (p: Principal) => ({ type: 'dispute' as const, principal: p, payload: { target: { spec_id: rec0.spec_id }, reason: 'wrong_value' } });

describe('promotion: extracted -> checked', () => {
  it('starts every new record at extracted', () => {
    expect(run([addSource(alice), create(alice)]).state).toBe('extracted');
  });

  it('does not promote on the author\'s own check, same operator, same run or same credential', () => {
    const own = run([create(alice), checkBody(alice, rec0)]);
    expect(own.state).toBe('extracted');
    expect(own.cur!.checks[0].reasons).toContain('same operator as the author');
    expect(own.R.warnings.join()).toMatch(/not counted/);

    const sameRun = { ...bob, run_id: alice.run_id };
    expect(run([create(alice), checkBody(sameRun, rec0)]).state).toBe('extracted');

    // a second key of the author is the same operator: not independent (credential lineage differs, operator rule still bites)
    const author2 = principal('alice#2');
    expect(author2.operator_id).toBe('alice');
    expect(run([create(alice), checkBody(author2, rec0)]).state).toBe('extracted');
  });

  it('does not count a second check by an operator that already checked', () => {
    const r = run([create(alice), checkBody(bob, rec0), checkBody(principal('bob#2', 'gpt', 'run-2'), rec0)]);
    expect(r.cur!.checks[1].counted).toBe(false);
    expect(r.cur!.checks[1].reasons).toContain('operator already checked this version');
  });

  it('promotes on one independent matching check, comparing after unit normalisation', () => {
    expect(run([create(alice), checkBody(bob, rec0)]).state).toBe('checked');
    const other = checkBody(bob, rec0);
    other.payload.re_extracted.values.max = { value: 3e-4, unit_ucum: '%/Cel', si_value: 3e-6, si_unit: '1/K' }; // 3 ppm/Cel written as percent
    expect(run([create(alice), other]).state).toBe('checked');
  });

  it('treats a different number, page, table, sha256 or conditions as no match', () => {
    expectOverlay(run([create(alice), checkBody(bob, rec0, { typ: 2.6 })]));
    expectOverlay(run([create(alice), checkBody(bob, rec0, { pdf_page: 5 })]));
    const cond = checkBody(bob, rec0);
    cond.payload.re_extracted.conditions = { ...rec0.conditions, row: { ambient_temperature: { value: 85, unit_ucum: 'Cel' } } };
    expectOverlay(run([create(alice), cond]));
    const wrongSha = run([create(alice), checkBody(bob, rec0, { sha: 'c'.repeat(64) })]);
    expect(wrongSha.state).toBe('extracted'); // invalid check: ignored, not even a dissent
    expect(wrongSha.cur!.checks[0].counted).toBe(false);
  });

  it('turns a dissenting check into a disputed overlay and a maintainer resolve restores the state', () => {
    const c = ctx({ maintainers: ['maint'] });
    const r = run([create(alice), checkBody(bob, rec0, { mode: 'mismatch' })], c);
    expectOverlay(r); // evidence state stays extracted, overlay set
    const r2 = run([create(alice), checkBody(bob, rec0, { mode: 'mismatch' }), checkBody(carol, rec0), resolve(principal('maint'), 2)], c);
    expect(r2.state).toBe('checked'); // carol's matching check counts once the dissent is resolved
    // only a maintainer may resolve
    const r3 = run([create(alice), checkBody(bob, rec0, { mode: 'mismatch' }), resolve(carol, 2)], c);
    expect(r3.R.errors.join()).toMatch(/not a maintainer/);
    expectOverlay(r3);
  });

  it('keeps the evidence state of a checked record under a later dissent and blocks verification until it lifts', () => {
    const c = ctx({ maintainers: ['maint'] });
    const base = [...attestTwice, create(alice), checkBody(bob, rec0), checkBody(carol, rec0, { mode: 'mismatch' })];
    const r = run(base, c);
    expect(r.state).toBe('checked');
    expect(r.disputed).toBe(true);
    const blocked = run([...base, checkBody(dave, rec0), verify(alice, rec0)], c);
    expect(blocked.state).toBe('checked');
    expect(blocked.disputed).toBe(true);
    expect(blocked.R.errors.join()).toMatch(/open dissenting check exists/);
    const lifted = run([...base, resolve(principal('maint'), 5)], c);
    expect(lifted.state).toBe('checked');
    expect(lifted.disputed).toBe(false);
  });

  it('blocks promotion while a dispute is open', () => {
    expectOverlay(run([create(alice), dispute(carol), checkBody(bob, rec0)]));
    const c = ctx({ maintainers: ['maint'] });
    expect(run([create(alice), dispute(carol), checkBody(bob, rec0), resolve(principal('maint'), 2)], c)).toMatchObject({ state: 'checked', disputed: false });
  });

  it('lists open items and drops each one a maintainer resolves, in audit order', () => {
    const c = ctx({ maintainers: ['maint'] });
    const base = [create(alice), dispute(carol), checkBody(bob, rec0, { mode: 'mismatch' })];
    const open = (evs: any[]) => openItems(run(evs, c).cur!).map((i) => [i.audit_id, i.kind]);
    expect(open(base)).toEqual([[2, 'dispute'], [3, 'dissenting_check']]);
    expect(open([...base, resolve(principal('maint'), 2)])).toEqual([[3, 'dissenting_check']]);
    expect(open([...base, resolve(principal('maint'), 2), resolve(principal('maint'), 3)])).toEqual([]);
    expect(open([...base, resolve(carol, 2)])).toHaveLength(2); // a non-maintainer resolve changes nothing
  });
});

describe('promotion: checked -> verified', () => {
  const three = [checkBody(bob, rec0), checkBody(carol, rec0), checkBody(dave, rec0)];

  it('path A needs 3 agreeing checks from 3 operators and 2 model families', () => {
    const none = run([...attestTwice, create(alice), ...three, verify(alice, rec0)]);
    expect(none.R.errors).toEqual([]); // bob=gpt, carol=gemini, dave=claude, consensus: ok
    expect(none.state).toBe('verified');

    // only two operators
    const two = run([...attestTwice, create(alice), checkBody(bob, rec0), checkBody(carol, rec0), verify(alice, rec0)]);
    expect(two.state).toBe('checked');
    expect(two.R.errors.join()).toMatch(/path A: 2\/3 agreeing independent checks/);

    // one model family only
    const sameFam = [checkBody(principal('o1', 'claude'), rec0), checkBody(principal('o2', 'claude'), rec0), checkBody(principal('o3', 'claude'), rec0)];
    const fam = run([...attestTwice, create(alice), ...sameFam, verify(alice, rec0)]);
    expect(fam.state).toBe('checked');
    expect(fam.R.errors.join()).toMatch(/1\/2 distinct declared model families/);
  });

  it('path A needs hash consensus or an authoritative source', () => {
    const noConsensus = run([addSource(alice), create(alice), ...three, verify(alice, rec0)]);
    expect(noConsensus.state).toBe('checked');
    expect(noConsensus.R.errors.join()).toMatch(/no hash consensus/);
    const auth = run([addSource(alice), create(alice), ...three, verify(alice, rec0)], ctx({}, [{ sha256: 'a'.repeat(64), authoritative: true }]));
    expect(auth.state).toBe('verified');
  });

  it('path B lets a trusted operator verify with one independent check and a confirmed hash', () => {
    const t = ctx({ trusted_operators: ['alice', 'bob'] });
    const ok = run([addSource(alice), create(alice), checkBody(carol, rec0), verify(bob, rec0)], t); // alice's own attestation by a trusted operator confirms the hash
    expect(ok.R.errors).toEqual([]);
    expect(ok.state).toBe('verified');
    // untrusted caller
    const bad = run([addSource(alice), create(alice), checkBody(carol, rec0), verify(carol, rec0)], t);
    expect(bad.state).toBe('checked');
    expect(bad.R.errors.join()).toMatch(/caller is not a trusted operator/);
    // trusted caller but no independent check yet
    const none = run([addSource(alice), create(alice), verify(alice, rec0)], t);
    expect(none.state).toBe('extracted');
    // hash not confirmed
    const noHash = run([addSource(carol), create(alice), checkBody(dave, rec0), verify(bob, rec0)], t);
    expect(noHash.R.errors.join()).toMatch(/source hash not confirmed/);
  });

  it('never moves forward without evidence: a verify event with unmet conditions is an error', () => {
    const r = run([create(alice), verify(alice, rec0)]);
    expect(r.state).toBe('extracted');
    expect(r.R.errors.length).toBe(1);
  });

  it('evaluateVerify lists the unmet conditions for the server to return', () => {
    const r = run([addSource(alice), create(alice), checkBody(bob, rec0)]);
    const ev = evaluateVerify(r.cur!, alice, ctx(), r.R.attestors);
    expect(ev.ok).toBe(false);
    expect(ev.unmet.length).toBeGreaterThan(2);
  });
});

describe('edit and revert', () => {
  it('an edit of a checked record makes a new version at extracted and supersedes the old one', () => {
    const edited = record({ values: { ...rec0.values, max: { value: 3.5, unit_ucum: '[ppm]/Cel', si_value: 3.5e-6, si_unit: '1/K' } } });
    const r = run([addSource(alice), create(alice), checkBody(bob, rec0), edit(carol, edited, 1)]);
    expect(r.versions).toHaveLength(2);
    expect(r.versions[0].superseded).toBe(true);
    expect(r.versions[0].base).toBe('checked');
    expect(r.cur!.version).toBe(2);
    expect(r.state).toBe('extracted');
  });

  it('rejects a stale base_version', () => {
    const e1 = edit(carol, record({ notes: ['one'] }), 1);
    const e2 = edit(dave, record({ notes: ['two'] }), 1); // base 1 is stale after e1
    const r = run([create(alice), e1, e2]);
    expect(r.R.errors.join()).toMatch(/stale base_version 1/);
    expect(r.cur!.version).toBe(2);
  });

  it('a revert is a new version that restores earlier content and its prior state', () => {
    const edited = record({ notes: ['changed'] });
    const revertBody = (p: Principal) => ({
      type: 'revert' as const, principal: p,
      payload: { spec_id: rec0.spec_id, restore_version: 1, reason: 'bad edit', record: { ...(({ state: _s, ...x }) => x)(rec0), version: 3 } },
    });
    const c = ctx({ maintainers: ['maint'], trusted_operators: ['carol'] });
    const base = [addSource(alice), create(alice), checkBody(bob, rec0), edit(carol, edited, 1)];
    const r = run([...base, revertBody(principal('maint'))], c);
    expect(r.R.errors).toEqual([]);
    expect(r.versions).toHaveLength(3);
    expect(r.cur!.content.notes).toEqual([]);
    expect(r.state).toBe('checked'); // restored version's prior state
    expect(r.events).toHaveLength(5); // a new event, nothing rewritten
    // trusted operator may revert their own edit; nobody else
    expect(run([...base, revertBody(carol)], c).R.errors).toEqual([]);
    expect(run([...base, revertBody(dave)], c).R.errors.join()).toMatch(/may not revert/);
  });
});

describe('replay is deterministic over the chain', () => {
  it('gives the same result when replayed twice', () => {
    const events = chain([addSource(alice), create(alice), checkBody(bob, rec0)]);
    const a = replay(events, ctx());
    const b = replay(events, ctx());
    expect(versionState(a.versions.get(rec0.spec_id)![0])).toBe(versionState(b.versions.get(rec0.spec_id)![0]));
  });
});
