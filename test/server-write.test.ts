import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadStore, validateStore, verifyChain } from '../src/core/index.js';
import { SHA, SHA2, citation } from './fixtures/factory.js';
import { REC0, auditLines, bob, carol, checkArgs, commitCount, connect, dave, dirty, erin, ids, makeStore, setTrust, sh } from './fixtures/store.js';

let dir: string;
let s: Awaited<ReturnType<typeof connect>>;
beforeEach(async () => {
  dir = makeStore();
  s = await connect(dir);
});
afterEach(() => s.close());

const seedW = { op: 'seed', family: 'claude' };
const cond25 = { table_defaults: { ambient_temperature: { value: 25, unit_ucum: 'Cel' } }, condition_text: 'TA = 25 C (fake)' };
const newRec = (w = bob, over: Record<string, any> = {}) => ({
  part_id: 'ex.ex1000', parameter_id: 'vref.tempco', grade: 'high', condition_summary: 'ta25b', base_version: 0, citation: citation({ row_label: 'Fake drift, second row' }),
  change: { values: { typ: { value: 2, unit: '[ppm]/Cel' }, max: { value: 4, unit: '[ppm]/Cel' }, limit_kind: { typ: 'typical', max: 'guaranteed' } }, conditions: cond25 }, ...ids(w), ...over,
});
const store = () => loadStore(dir);
const errorsOf = () => validateStore(store(), { skipSysml: true }).filter((i) => i.severity === 'error');
const specIdOf = (r: any) => r.spec_id as string;

describe('every write', () => {
  it('is refused on main and leaves the repository untouched', async () => {
    sh(dir, 'branch', '-m', 'main');
    const before = { commits: commitCount(dir), lines: auditLines(dir) };
    const r = await s.call('edit_spec', newRec());
    expect(r).toMatchObject({ ok: false, effect: 'rejected' });
    expect(r.validation.errors[0]).toMatch(/"main".*work branch/);
    for (const [name, args] of [
      ['check_record', checkArgs(bob)],
      ['verify_record', { spec_id: REC0.spec_id, record_version: 1, ...ids(bob) }],
      ['dispute', { target: { spec_id: REC0.spec_id }, reason: 'vandalism', ...ids(bob) }],
      ['revert_edit', { spec_id: REC0.spec_id, record_version: 1, reason: 'x', ...ids(bob) }],
      ['add_part', { manufacturer: 'Example Corp', family: 'EX3000', category: 'vref', grades: [], orderables: [], ...ids(bob) }],
    ] as const) {
      const x = await s.call(name, args as any);
      expect(x.ok, name).toBe(false);
      expect(x.validation.errors.join(), name).toMatch(/main/);
    }
    expect({ commits: commitCount(dir), lines: auditLines(dir), dirty: dirty(dir) }).toEqual({ ...before, dirty: '' });
    expect((await s.call('edit_spec', { ...newRec(), dry_run: true })).effect).toBe('dry_run'); // a preview writes nothing, so it is allowed
  });

  it('needs both declarations, a matching run_id and the configured operator', async () => {
    const noDecl = await s.call('edit_spec', { ...newRec(), declaration: { facts_only: true, no_distributor_data: false } });
    expect(noDecl.validation.errors[0]).toMatch(/declaration/);
    const run = await s.call('edit_spec', { ...newRec(), run_id: 'other' });
    expect(run.validation.errors[0]).toMatch(/run_id/);
    const pinned = await connect(dir, 'alice');
    const x = await pinned.call('edit_spec', newRec()); // attestation says bob
    expect(x.validation.errors[0]).toMatch(/operator of your signing key \(alice\)/);
    await pinned.close();
    expect(auditLines(dir)).toBe(3);
  });

  it('writes one event and one git commit per write, keeps the hash chain intact and validates clean', async () => {
    const c0 = commitCount(dir);
    const l0 = auditLines(dir);
    const a = await s.call('edit_spec', newRec());
    const b = await s.call('check_record', checkArgs(carol));
    const c = await s.call('dispute', { target: { spec_id: REC0.spec_id }, reason: 'wrong_value', evidence: citation(), ...ids(dave) });
    expect([a.ok, b.ok, c.ok]).toEqual([true, true, true]);
    expect(commitCount(dir)).toBe(c0 + 3);
    expect(auditLines(dir)).toBe(l0 + 3);
    expect(verifyChain(store().events)).toEqual([]);
    expect(errorsOf()).toEqual([]);
    expect(dirty(dir)).toBe('');
    expect(sh(dir, 'log', '-1', '--format=%an|%s').trim()).toMatch(/^dave\|dispute: dispute /);
    expect(sh(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('work'); // committed on the work branch, never pushed
  });
});

describe('edit_spec', () => {
  it('creates a record at extracted with an envelope, then edits it with the current base_version', async () => {
    const r = await s.call('edit_spec', newRec());
    expect(r).toMatchObject({ ok: true, effect: 'applied', record_version: 1, state_after: 'extracted', disputed: false, audit_id: 4 });
    expect(r.validation).toEqual({ errors: [], warnings: expect.any(Array) });
    expect(r.diff.map((d: any) => d.path)).toContain('values.max.value');
    const id = specIdOf(r);
    expect(id).toMatch(/^ex\.ex1000\/high\/vref\.tempco\/ta25b@[0-9a-f]{6}$/);
    const rec = store().parts.find((p) => p.data.part.id === 'ex.ex1000')!.data.records.find((x) => x.spec_id === id)!;
    expect(rec.values.max).toMatchObject({ value: 4, unit_ucum: '[ppm]/Cel', si_value: 4e-6, si_unit: '1/K' }); // SI recomputed server-side
    const e = await s.call('edit_spec', { spec_id: id, base_version: 1, change: { values: { max: { value: 4.5, unit: '[ppm]/Cel' } } }, citation: citation({ row_label: 'Fake drift, second row' }), rationale: 'reread', ...ids(carol) });
    expect(e).toMatchObject({ ok: true, record_version: 2, state_after: 'extracted' });
    expect(e.diff).toEqual([{ path: 'values.max.value', from: 4, to: 4.5 }]);
    expect(errorsOf()).toEqual([]);
  });

  it('rejects a stale base_version with the current version, and a missing record with a non-zero base', async () => {
    const id = specIdOf(await s.call('edit_spec', newRec()));
    await s.call('edit_spec', { spec_id: id, base_version: 1, change: { notes: ['n'] }, citation: citation({ row_label: 'Fake drift, second row' }), ...ids(bob) });
    const lines = auditLines(dir);
    const stale = await s.call('edit_spec', { spec_id: id, base_version: 1, change: { notes: ['m'] }, citation: citation({ row_label: 'Fake drift, second row' }), ...ids(carol) });
    expect(stale).toMatchObject({ ok: false, effect: 'rejected', current_version: 2 });
    expect(stale.validation.errors[0]).toMatch(/stale base_version 1.*current version of .* is 2/);
    expect(stale.current_record.version).toBe(2);
    const ghost = await s.call('edit_spec', { ...newRec(), base_version: 3, condition_summary: 'zz' });
    expect(ghost.validation.errors[0]).toMatch(/base_version 0 to create/);
    expect(auditLines(dir)).toBe(lines);
  });

  it('previews with dry_run and writes nothing', async () => {
    const before = { commits: commitCount(dir), lines: auditLines(dir) };
    const r = await s.call('edit_spec', { ...newRec(), dry_run: true });
    expect(r).toMatchObject({ ok: true, effect: 'dry_run', record_version: 1, audit_id: null });
    expect(r.diff.length).toBeGreaterThan(0);
    expect({ commits: commitCount(dir), lines: auditLines(dir) }).toEqual(before);
  });

  it('rejects invalid records, never writes them, and leaves the working tree clean', async () => {
    const before = { commits: commitCount(dir), lines: auditLines(dir) };
    const bad = [
      newRec(bob, { change: { values: { typ: { value: 5, unit: '[ppm]/Cel' }, max: { value: 4, unit: '[ppm]/Cel' } }, conditions: cond25 } }), // typ > max
      newRec(bob, { change: { values: { max: { value: 4, unit: 'V' } }, conditions: cond25 } }), // wrong dimension
      newRec(bob, { change: { values: { max: { value: 4, unit: 'furlong' } }, conditions: cond25 } }), // unknown unit
      newRec(bob, { parameter_id: 'vref.nonsense' }),
      newRec(bob, { citation: citation({ pdf_page: 99 }) }), // beyond the page count
      newRec(bob, { citation: citation({ sha256: SHA2 }) }), // not the registered hash
      newRec(bob, { part_id: 'ex.unknown' }),
    ];
    for (const args of bad) {
      const r = await s.call('edit_spec', args);
      expect(r.ok, JSON.stringify(args.change)).toBe(false);
      expect(r.validation.errors.length).toBeGreaterThan(0);
    }
    expect({ commits: commitCount(dir), lines: auditLines(dir), dirty: dirty(dir) }).toEqual({ ...before, dirty: '' });
  });

  it('warns on a change of more than 10x, and on an attestation for a different file', async () => {
    const id = specIdOf(await s.call('edit_spec', newRec()));
    const r = await s.call('edit_spec', { spec_id: id, base_version: 1, change: { values: { max: { value: 400, unit: '[ppm]/Cel' } } }, citation: citation({ row_label: 'Fake drift, second row' }), ...ids(bob) });
    expect(r.validation.warnings.join()).toMatch(/more than 10x/);
    const other = ids(carol);
    other.agent_attestation.accessed_pdf_sha256 = SHA2;
    const w = await s.call('edit_spec', newRec(carol, { ...other, condition_summary: 'ta25c' }));
    expect(w.validation.warnings.join()).toMatch(/accessed_pdf_sha256/);
  });

  it('is idempotent: a retry with the same key returns the original result and writes no second event', async () => {
    const args = newRec(bob, { idempotency_key: 'fixed-key' });
    const a = await s.call('edit_spec', args);
    const lines = auditLines(dir);
    const commits = commitCount(dir);
    const b = await s.call('edit_spec', args);
    expect(b).toMatchObject({ ok: true, audit_id: a.audit_id, record_version: 1, idempotent_replay: true });
    // after a server restart the original is rebuilt from the log
    const again = await connect(dir);
    const c = await again.call('edit_spec', args);
    await again.close();
    expect(c).toMatchObject({ ok: true, audit_id: a.audit_id, idempotent_replay: true });
    expect({ lines: auditLines(dir), commits: commitCount(dir) }).toEqual({ lines, commits });
  });
});

describe('add_part', () => {
  const part = (over: Record<string, any> = {}) => ({
    manufacturer: 'Example Corp', family: 'EX3000', category: 'vref', grades: [{ id: 'high', name: 'High' }],
    orderables: [{ mpn: 'EX3000-H', grade: 'high', citation: citation({ row_label: 'Fake ordering table' }) }], ...ids(bob), ...over,
  });
  it('creates a part with a cited grade map, then extends it, and is idempotent when nothing is new', async () => {
    const r = await s.call('add_part', part());
    expect(r).toMatchObject({ ok: true, effect: 'applied', part_id: 'ex.ex3000', created: true, duplicate_candidates: [] });
    const f = store().parts.find((p) => p.data.part.id === 'ex.ex3000')!;
    expect(f.file).toBe('data/parts/ex/ex3000.json');
    expect(f.data.part).toMatchObject({ coverage: 'partial', orderables: [{ mpn: 'EX3000-H', grade: 'high' }] });
    const more = await s.call('add_part', part({ grades: [{ id: 'high', name: 'High' }, { id: 'std', name: 'Standard' }], orderables: [{ mpn: 'EX3000-S', grade: 'std', citation: citation({ row_label: 'Fake ordering table' }) }], ...ids(carol) }));
    expect(more.ok).toBe(true);
    const lines = auditLines(dir);
    const same = await s.call('add_part', part(ids(carol)));
    expect(same).toMatchObject({ ok: true, audit_id: null, status: 'already_present' });
    expect(auditLines(dir)).toBe(lines);
    expect(errorsOf()).toEqual([]);
  });
  it('creates a no_source shell, lifts it to partial when orderables arrive, and rejects an identity change', async () => {
    await s.call('add_part', part({ family: 'EX4000', orderables: [], grades: [] }));
    expect(store().parts.find((p) => p.data.part.id === 'ex.ex4000')!.data.part.coverage).toBe('no_source');
    expect((await s.call('resolve_part', { family: 'EX4000' })).parts[0].message).toMatch(/not covered/);
    const up = await s.call('add_part', part({ family: 'EX4000', orderables: [{ mpn: 'EX4000-H', grade: 'high', citation: citation() }] }));
    expect(up.ok).toBe(true);
    expect(store().parts.find((p) => p.data.part.id === 'ex.ex4000')!.data.part.coverage).toBe('partial');
    const clash = await s.call('add_part', part({ family: 'EX4000', category: 'adc' }));
    expect(clash.validation.errors[0]).toMatch(/category/);
    await s.call('add_part', part());
    const dup = await s.call('add_part', part({ family: 'EX9000', manufacturer: 'Example Corp', orderables: [{ mpn: 'ex3000-h', grade: 'high', citation: citation() }] }));
    expect(dup.duplicate_candidates).toEqual(['ex.ex3000']);
  });
  it('rejects a grade-map citation to an unknown source', async () => {
    const r = await s.call('add_part', part({ orderables: [{ mpn: 'EX3000-H', grade: 'high', citation: citation({ source_id: 'nope' }) }] }));
    expect(r.validation.errors.join()).toMatch(/source_id nope/);
  });
});

describe('add_source', () => {
  const src = (over: Record<string, any> = {}) => ({
    url: 'https://www.example.com/ds/ex2000.pdf', manufacturer: 'Example Corp', title: 'EX2000 fake test datasheet', document_type: 'datasheet', revision: 'Rev. A (fake)', doc_date: '2026-02-01',
    sha256: SHA2, byte_size: 2000, page_count: 8, access_declaration: { public_manufacturer_url: true, no_login: true, no_nda: true }, ...ids(bob), ...over,
  });
  it('rejects distributor hosts, unverifiable declarations and malformed hashes', async () => {
    const d = await s.call('add_source', src({ url: 'https://www.digikey.com/en/products/ex2000.pdf' }));
    expect(d.validation.errors[0]).toMatch(/distributor or aggregator/);
    expect((await s.call('add_source', src({ url: 'https://octopart.com/ex2000.pdf' }))).ok).toBe(false);
    expect((await s.call('add_source', src({ url: 'http://www.example.com/x.pdf' }))).validation.errors[0]).toMatch(/https/);
    expect((await s.call('add_source', src({ access_declaration: { public_manufacturer_url: true, no_login: false, no_nda: true } }))).validation.errors[0]).toMatch(/access_declaration/);
    expect((await s.call('add_source', src({ sha256: 'xyz' }))).protocol_error).toBeTruthy();
    expect(auditLines(dir)).toBe(3);
  });
  it('registers a new source, attests an existing hash idempotently, and reaches hash consensus with two operators', async () => {
    const a = await s.call('add_source', src());
    expect(a).toMatchObject({ ok: true, status: 'created', attestation_count: 1, hash_consensus: false });
    expect(a.validation.warnings.join()).toMatch(/allowlist/); // example.com is only known to tests
    const id = a.source_id;
    const b = await s.call('add_source', src(ids(carol)));
    expect(b).toMatchObject({ ok: true, source_id: id, status: 'attested_existing_source', attestation_count: 2, hash_consensus: true });
    const lines = auditLines(dir);
    const c = await s.call('add_source', src(ids(carol)));
    expect(c).toMatchObject({ ok: true, status: 'already_attested', audit_id: null });
    expect(auditLines(dir)).toBe(lines);
    expect((await s.call('get_source', { document_id: id })).hash_consensus).toBe(true);
    expect(errorsOf()).toEqual([]);
  });
  it('flags the old source possibly_superseded when the same URL arrives with a new hash', async () => {
    const r = await s.call('add_source', src({ url: 'https://www.example.com/ds/ex1000.pdf', revision: 'Rev. B (fake)', sha256: 'c'.repeat(64) }));
    expect(r).toMatchObject({ ok: true, status: 'created', flagged_possibly_superseded: ['ex-ds-1'] });
    expect((await s.call('get_source', { document_id: 'ex-ds-1' })).status).toBe('possibly_superseded');
    expect((await s.call('get_source', { document_id: r.source_id })).status).toBe('current');
    expect(store().sources.find((x) => x.data.document_id === 'ex-ds-1')!.data.sha256).toBe(SHA); // the old hash is never changed
  });
});

describe('check_record', () => {
  it('does not promote on a self-check, the same operator, or a shared run_id', async () => {
    const own = await s.call('check_record', checkArgs(seedW));
    expect(own).toMatchObject({ ok: true, verdict: 'match', state_after: 'extracted' });
    expect(own.independence.counted).toBe(false);
    expect(own.independence.rules.find((r: any) => r.rule === 'different operator than the author').passed).toBe(false);
    expect(own.validation.warnings.join()).toMatch(/not counted/);
    const sameRun = await s.call('check_record', checkArgs({ op: 'bob', family: 'gpt', run: 'run-seed' }));
    expect(sameRun.independence.failed).toContain('same run_id as the author');
    expect(sameRun.state_after).toBe('extracted');
    expect(sameRun.agreeing_independent_checks).toBe(0);
  });
  it('promotes extracted to checked on one independent matching check, comparing after unit normalisation', async () => {
    const args = checkArgs(bob, { re_extracted: { values: { typ: { value: 2.5e-4, unit: '%/Cel' }, max: { value: 3, unit: '[ppm]/Cel' } }, conditions: { table_defaults: { ambient_temperature: { value: 298.15, unit_ucum: 'K' } }, row: {}, by_statistic_overrides: {} } } });
    const r = await s.call('check_record', args);
    expect(r).toMatchObject({ ok: true, verdict: 'match', state_after: 'checked', disputed: false, agreeing_independent_checks: 1 });
    expect(r.independence).toMatchObject({ counted: true, failed: [] });
    const again = await s.call('check_record', checkArgs({ op: 'bob', family: 'gpt', run: 'run-bob-2' }));
    expect(again.independence.failed).toContain('operator already checked this version');
    expect(again.agreeing_independent_checks).toBe(1);
    expect((await s.call('get_specs', { part: 'EX1000', min_state: 'checked' })).results[0].records[0].confidence).toMatchObject({ independent_checks: 1, operators: ['bob'], model_families: ['gpt'] });
  });
  it('treats a dissent as the disputed overlay: the state is kept and nothing is promoted', async () => {
    const m = await s.call('check_record', checkArgs(bob, { mode: 'mismatch', note: 'I read 2.9 ppm' }));
    expect(m).toMatchObject({ ok: true, verdict: 'mismatch', state_after: 'extracted', disputed: true, dissent_open: true });
    const later = await s.call('check_record', checkArgs(carol));
    expect(later).toMatchObject({ verdict: 'match', state_after: 'extracted', disputed: true });
    const wrongNumber = await s.call('check_record', checkArgs(dave, { re_extracted: { values: { typ: { value: 9, unit: '[ppm]/Cel' }, max: { value: 3, unit: '[ppm]/Cel' } }, conditions: REC0.conditions } }));
    expect(wrongNumber.verdict).toBe('mismatch');
    expect(wrongNumber.diff.differences_from_stored_reading).toContain('typ: different value');
    expect((await s.call('get_specs', { part: 'EX1000' })).results[0].records[0]).toMatchObject({ state: 'extracted', disputed: true });
    expect(errorsOf()).toEqual([]);
  });
  it('rejects a mismatch without a note, an unknown version, and a citation to an unregistered hash', async () => {
    expect((await s.call('check_record', checkArgs(bob, { mode: 'mismatch' }))).validation.errors[0]).toMatch(/note/);
    expect((await s.call('check_record', checkArgs(bob, {}, REC0.spec_id, 7))).validation.errors[0]).toMatch(/unknown version/);
    const sha = await s.call('check_record', checkArgs(bob, { citation: { ...checkArgs(bob).citation, sha256: 'd'.repeat(64) } }));
    expect(sha.validation.errors.join()).toMatch(/registered sha256/);
    expect(auditLines(dir)).toBe(3);
  });
});

describe('verify_record', () => {
  const attestHash = async () => {
    for (const w of [bob]) await s.call('add_source', { url: 'https://www.example.com/ds/ex1000.pdf', manufacturer: 'Example Corp', title: 'EX1000 fake test datasheet', document_type: 'datasheet', revision: 'Rev. A (fake)', doc_date: '2026-01-01', sha256: SHA, byte_size: 1000, page_count: 10, access_declaration: { public_manufacturer_url: true, no_login: true, no_nda: true }, ...ids(w) });
  };
  const verify = (w = erin, version = 1) => s.call('verify_record', { spec_id: REC0.spec_id, record_version: version, ...ids(w) });

  it('returns the unmet conditions and writes nothing while the evidence is missing', async () => {
    const none = await verify();
    expect(none).toMatchObject({ ok: false, effect: 'rejected' });
    expect(none.unmet.join('\n')).toMatch(/state is extracted; needs an independent check first/);
    await s.call('check_record', checkArgs(bob));
    const one = await verify();
    expect(one.unmet.join('\n')).toMatch(/path A: 1\/3 agreeing independent checks/);
    expect(one.unmet.join('\n')).toMatch(/path A: 1\/3 distinct operators/);
    expect(one.unmet.join('\n')).toMatch(/path A: 1\/2 distinct declared model families/);
    expect(one.unmet.join('\n')).toMatch(/no hash consensus/);
    expect(one.unmet.join('\n')).toMatch(/path B: caller is not a trusted operator/);
    expect(one.qualifying_checks).toEqual([{ audit_id: 4, operator_id: 'bob', model_family: 'gpt' }]);
    expect(auditLines(dir)).toBe(4);
  });

  it('path A: three independent checks from three operators and two families on a hash-consensus source verify the record', async () => {
    await attestHash(); // seed + bob attested the same sha256
    for (const w of [bob, carol]) await s.call('check_record', checkArgs(w));
    const partial = await verify();
    expect(partial.unmet.join('\n')).toMatch(/2\/3 agreeing independent checks/);
    expect(partial.unmet.join('\n')).not.toMatch(/hash consensus/);
    await s.call('check_record', checkArgs(dave));
    const v = await verify();
    expect(v).toMatchObject({ ok: true, effect: 'applied', state_after: 'verified', record_version: 1, path: 'A' });
    expect(v.qualifying_checks.map((c: any) => c.operator_id)).toEqual(['bob', 'carol', 'dave']);
    const got = (await s.call('get_specs', { part: 'EX1000', min_state: 'verified' })).results[0].records[0];
    expect(got).toMatchObject({ state: 'verified', disputed: false });
    expect(got.confidence).toMatchObject({ independent_checks: 3, operators: ['bob', 'carol', 'dave'], model_families: ['claude', 'gemini', 'gpt'], hash_consensus: true });
    expect((await verify(erin)).status).toBe('already_verified');
    expect(errorsOf()).toEqual([]);
  });

  it('is blocked by an open dispute even when the counts are met, and by a stale version', async () => {
    await attestHash();
    for (const w of [bob, carol, dave]) await s.call('check_record', checkArgs(w));
    const d = await s.call('dispute', { target: { spec_id: REC0.spec_id }, reason: 'wrong_condition', evidence: citation(), ...ids(erin) });
    expect(d).toMatchObject({ ok: true, disputed: true, state_after: 'checked' });
    const blocked = await verify();
    expect(blocked.ok).toBe(false);
    expect(blocked.unmet.join()).toMatch(/open dispute/);
    expect((await verify(erin, 2)).validation.errors[0]).toMatch(/not current/);
  });

  it('path B: a trusted operator verifies on one independent check and a trusted attestation', async () => {
    setTrust(dir, { trusted_operators: ['erin', 'bob'] }); // path B: caller plus the author or a checker must be trusted
    await s.call('check_record', checkArgs(bob));
    await s.call('add_source', { url: 'https://www.example.com/ds/ex1000.pdf', manufacturer: 'Example Corp', title: 'EX1000 fake test datasheet', document_type: 'datasheet', revision: 'Rev. A (fake)', doc_date: '2026-01-01', sha256: SHA, byte_size: 1000, page_count: 10, access_declaration: { public_manufacturer_url: true, no_login: true, no_nda: true }, ...ids(erin) });
    const v = await verify(erin);
    expect(v.unmet ?? []).toEqual([]);
    expect(v).toMatchObject({ ok: true, state_after: 'verified', path: 'B' });
  });
});

describe('dispute', () => {
  it('sets the overlay on a record, needs evidence, and allows one open dispute per operator and record', async () => {
    expect((await s.call('dispute', { target: { spec_id: REC0.spec_id }, reason: 'wrong_value', ...ids(bob) })).validation.errors[0]).toMatch(/needs evidence/);
    const d = await s.call('dispute', { target: { spec_id: REC0.spec_id }, reason: 'wrong_value', evidence: { ...citation(), proposed_value: { value: 2.9, unit: '[ppm]/Cel' } }, ...ids(bob) });
    expect(d).toMatchObject({ ok: true, effect: 'applied', disputed: true, state_after: 'extracted', banner_applied: true, dispute_id: 4 });
    expect((await s.call('dispute', { target: { spec_id: REC0.spec_id }, reason: 'vandalism', ...ids(bob) })).validation.errors[0]).toMatch(/already have an open dispute/);
    // while the overlay is open an independent matching check does not promote
    const c = await s.call('check_record', checkArgs(carol));
    expect(c).toMatchObject({ verdict: 'match', state_after: 'extracted', disputed: true });
    expect((await s.call('get_history', { spec_id: REC0.spec_id })).events.map((e: any) => e.type)).toEqual(['create', 'dispute', 'check']);
    expect(errorsOf()).toEqual([]);
  });
  it('logs source and part disputes without touching record states, and rejects unknown targets', async () => {
    const src = await s.call('dispute', { target: { source_id: 'ex-ds-1' }, reason: 'hash_mismatch', evidence: citation(), ...ids(bob) });
    expect(src).toMatchObject({ ok: true, disputed: null, banner_applied: false });
    expect((await s.call('dispute', { target: { part_id: 'ex.ex1000' }, reason: 'license_concern', ...ids(bob) })).ok).toBe(true);
    expect((await s.call('dispute', { target: { part_id: 'ex.nope' }, reason: 'vandalism', ...ids(bob) })).ok).toBe(false);
    expect((await s.call('dispute', { target: { spec_id: REC0.spec_id, part_id: 'ex.ex1000' }, reason: 'vandalism', ...ids(bob) })).ok).toBe(false);
    expect((await s.call('get_specs', { part: 'EX1000' })).results[0].records[0].disputed).toBe(false);
  });
});

describe('revert_edit', () => {
  const edited = async () => {
    const e = await s.call('edit_spec', { spec_id: REC0.spec_id, base_version: 1, change: { values: { max: { value: 3.2, unit: '[ppm]/Cel' } } }, citation: citation(), ...ids(bob) });
    expect(e).toMatchObject({ ok: true, record_version: 2 });
  };
  it('refuses an operator who is neither a maintainer nor trusted on their own edit', async () => {
    await edited();
    const lines = auditLines(dir);
    const r = await s.call('revert_edit', { spec_id: REC0.spec_id, record_version: 1, reason: 'bad edit', ...ids(carol) });
    expect(r.validation.errors[0]).toMatch(/may not revert/);
    setTrust(dir, { trusted_operators: ['carol'] }); // trusted, but bob wrote the edit
    expect((await s.call('revert_edit', { spec_id: REC0.spec_id, record_version: 1, reason: 'bad edit', ...ids(carol) })).ok).toBe(false);
    expect(auditLines(dir)).toBe(lines);
  });
  it('lets a maintainer restore version 1 as a NEW version 3; history keeps every event', async () => {
    await edited();
    setTrust(dir, { maintainers: ['maint'] });
    const r = await s.call('revert_edit', { spec_id: REC0.spec_id, record_version: 1, reason: 'bad edit', ...ids({ op: 'maint', family: 'claude' }) });
    expect(r).toMatchObject({ ok: true, effect: 'applied', record_version: 3, state_after: 'extracted' });
    expect(r.diff).toEqual([{ path: 'values.max.value', from: 3.2, to: 3 }]);
    const h = (await s.call('get_history', { spec_id: REC0.spec_id })).events;
    expect(h.map((e: any) => e.type)).toEqual(['create', 'edit', 'revert']);
    expect(h[2].summary).toMatchObject({ version: 3, restore_version: 1, reason: 'bad edit' });
    const rec = store().parts.find((p) => p.data.part.id === 'ex.ex1000')!.data.records.find((x) => x.spec_id === REC0.spec_id)!;
    expect(rec.version).toBe(3);
    expect(rec.values.max!.value).toBe(3);
    expect(store().events.filter((e) => e.type === 'edit')).toHaveLength(1); // the edit event is still there
    expect(verifyChain(store().events)).toEqual([]);
    expect(errorsOf()).toEqual([]);
    expect((await s.call('revert_edit', { spec_id: REC0.spec_id, record_version: 3, reason: 'x', ...ids({ op: 'maint' }) })).validation.errors[0]).toMatch(/already the current/);
  });
  it('lets a trusted operator revert their own edit, and restores the earlier evidence state', async () => {
    setTrust(dir, { trusted_operators: ['bob'] });
    await s.call('check_record', checkArgs(carol)); // v1 -> checked
    await edited(); // bob's edit: v2 extracted
    const r = await s.call('revert_edit', { spec_id: REC0.spec_id, record_version: 1, reason: 'mine, wrong', ...ids(bob) });
    expect(r).toMatchObject({ ok: true, record_version: 3, state_after: 'checked' }); // restored state, with its carried checks
    expect(errorsOf()).toEqual([]);
  });
});

describe('local trust boundary and storage', () => {
  it('commits only the touched files and refuses to overwrite uncommitted edits to them', async () => {
    const part = path.join(dir, 'data/parts/ex/ex1000.json');
    const raw = readFileSync(part, 'utf8');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(part, raw + '\n'); // an uncommitted hand edit to a file this write touches
    const r = await s.call('edit_spec', newRec());
    expect(r.validation.errors[0]).toMatch(/uncommitted changes/);
    expect(auditLines(dir)).toBe(3);
  });
});
