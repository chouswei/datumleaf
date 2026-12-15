import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PACKAGE_ROOT, classifyHost, conditionsHash, loadStore, looksLikeProse, trackedFileIssues, validateRepo, verifyChain, type PartFile, type Source, type SpecRecord } from '../src/core/index.js';
import { alice, addSource, chain, create, part, record, source, writeRepo, citation } from './fixtures/factory.js';
import { readFileSync, writeFileSync } from 'node:fs';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function repoFor(rec: SpecRecord, o: { src?: Partial<Source>; part?: Partial<PartFile['part']> } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'datumleaf-'));
  dirs.push(dir);
  const events = chain([addSource(alice), create(alice, rec)]);
  writeRepo(dir, { sources: [source({ attestations: [{ operator_id: 'alice', at: '2026-01-01T00:00:00Z' }], ...o.src })], part: part(o.part), records: [rec], events });
  return dir;
}
const run = (dir: string) => validateRepo(dir, { extraAllowedHosts: ['example.com'] });
const errors = (dir: string) => run(dir).filter((i) => i.severity === 'error').map((i) => i.message);

describe('validator', () => {
  it('passes a good record', () => {
    expect(errors(repoFor(record()))).toEqual([]);
  });

  it('rejects a unit of the wrong dimension', () => {
    const r = record();
    r.values.typ = { value: 2.5, unit_ucum: 'V', si_value: 2.5, si_unit: 'V' };
    r.values.max = null;
    r.values.limit_kind = { typ: 'typical' };
    expect(errors(repoFor(r)).join('\n')).toMatch(/dimension voltage, parameter needs per_temperature/);
  });

  it('rejects a si_value that does not equal value * factor', () => {
    const r = record();
    r.values.max!.si_value = 3.1e-6;
    expect(errors(repoFor(r)).join('\n')).toMatch(/max: si_value/);
  });

  it('rejects min > typ', () => {
    const r = record();
    r.values.min = { value: 5, unit_ucum: '[ppm]/Cel', si_value: 5e-6, si_unit: '1/K' };
    r.values.limit_kind.min = 'guaranteed';
    expect(errors(repoFor(r)).join('\n')).toMatch(/min \(.*\) is greater than typ/);
  });

  it('applies the symmetric rule: magnitudes only, and only where allowed', () => {
    const r = record({ parameter: { id: 'vref.tempco' } });
    r.values.symmetric = true;
    expect(errors(repoFor(r)).join('\n')).toMatch(/symmetric is not allowed for vref.tempco/);
  });

  it('rejects a citation whose page is outside the source', () => {
    const r = record({ citation: citation({ pdf_page: 11 }) });
    expect(errors(repoFor(r)).join('\n')).toMatch(/pdf_page 11 outside 1\.\.10/);
  });

  it('rejects a citation with the wrong sha256 or a missing source', () => {
    expect(errors(repoFor(record({ citation: citation({ sha256: 'c'.repeat(64) }) }))).join('\n')).toMatch(/sha256 does not equal/);
    expect(errors(repoFor(record({ citation: citation({ source_id: 'nope' }) }))).join('\n')).toMatch(/no data\/sources file/);
  });

  it('rejects an empty table id and an over-long row label and quote', () => {
    const msgs = errors(repoFor(record({ citation: citation({ table_id: '', row_label: 'x'.repeat(121), quote: 'q'.repeat(201) }) }))).join('\n');
    expect(msgs).toMatch(/schema|table_id is empty/);
    expect(msgs).toMatch(/row_label|quote/);
  });

  it('rejects a distributor URL and warns on an unknown host', () => {
    const bad = repoFor(record(), { src: { url: 'https://www.digikey.com/en/products/ex1000.pdf' } });
    expect(errors(bad).join('\n')).toMatch(/distributor or aggregator/);
    const dir = repoFor(record(), { src: { url: 'https://unknown-host.test/x.pdf' } });
    expect(run(dir).some((i) => i.severity === 'warning' && /not on the manufacturer allowlist/.test(i.message))).toBe(true);
    expect(classifyHost('https://www.mouser.com/x', loadStore(PACKAGE_ROOT).hosts)).toBe('blocked');
    expect(classifyHost('https://rs-online.com/x', loadStore(PACKAGE_ROOT).hosts)).toBe('blocked');
    expect(classifyHost('https://www.ti.com/lit/ds/x.pdf', loadStore(PACKAGE_ROOT).hosts)).toBe('allowed');
    expect(classifyHost('http://www.ti.com/x', loadStore(PACKAGE_ROOT).hosts)).toBe('invalid');
  });

  it('requires an orderable grade map for every grade a record uses', () => {
    const dir = repoFor(record(), { part: { orderables: [] } });
    expect(errors(dir).join('\n')).toMatch(/no orderable MPN maps to grade high/);
  });

  it('keeps a no_source part shell empty', () => {
    const dir = repoFor(record(), { part: { coverage: 'no_source' } });
    expect(errors(dir).join('\n')).toMatch(/no_source/);
  });

  it('fails when the stored state differs from the replayed state', () => {
    const r = record({ state: 'verified' });
    const dir = repoFor(r);
    expect(errors(dir).join('\n')).toMatch(/stored state "verified" differs from replayed state "extracted"/);
  });

  it('fails when the stored disputed overlay differs from the replayed overlay', () => {
    const dir = repoFor(record({ disputed: true }));
    expect(errors(dir).join('\n')).toMatch(/stored disputed overlay true differs from replayed overlay false/);
  });

  it('fails when a record has no history', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'datumleaf-'));
    dirs.push(dir);
    writeRepo(dir, { sources: [source()], records: [record()], events: [] });
    expect(errors(dir).join('\n')).toMatch(/no create event/);
  });

  it('detects a tampered hash chain', () => {
    const dir = repoFor(record());
    const f = path.join(dir, 'data/history/audit.jsonl');
    writeFileSync(f, readFileSync(f, 'utf8').replace('"alice"', '"mallory"'));
    expect(errors(dir).join('\n')).toMatch(/hash does not match its content/);
    const events = chain([addSource(alice), create(alice)]);
    expect(verifyChain(events)).toEqual([]);
    expect(verifyChain([events[1]]).join()).toMatch(/seq is 2|prev_hash/);
  });

  it('rejects tracked PDFs and images but accepts data files', () => {
    const issues = trackedFileIssues('.', ['data/parts/ex/a.json', 'ds/sheet.PDF', 'docs/x.png']);
    expect(issues.map((i) => i.file)).toEqual(['ds/sheet.PDF', 'docs/x.png']);
  });

  it('warns on prose-like notes and recognises prose heuristically', () => {
    const r = record({ notes: ['The device shall be operated within the limits given. Exceeding them may damage it. See the application section for details.'] });
    expect(run(repoFor(r)).some((i) => i.severity === 'warning' && /prose/.test(i.message))).toBe(true);
    expect(looksLikeProse('Typical, from table')).toBe(false);
  });

  it('checks the spec_id format and conditions hash', () => {
    const r = record();
    expect(r.spec_id.endsWith('@' + conditionsHash(r.conditions))).toBe(true);
    const bad = record({ spec_id: 'ex.ex1000/low/vref.tempco/x@abcdef' });
    expect(errors(repoFor(bad)).join('\n')).toMatch(/grade segment low differs/);
  });

  it('keeps the real repository valid (vocab, units, SysML literals, schemas)', () => {
    const issues = validateRepo(PACKAGE_ROOT).filter((i) => i.severity === 'error');
    expect(issues).toEqual([]);
  });

  it('flags a SysML literal that is missing from the vocabulary', () => {
    const store = loadStore(PACKAGE_ROOT);
    store.params.delete('vref.tempco');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return import('../src/core/index.js').then(({ validateVocab }) => {
      expect(validateVocab(store).map((i) => i.message).join('\n')).toMatch(/VrefParameter literal tempco has no vocab entry/);
    });
  });

  it('tolerates only the two pending desk literals, with a warning', async () => {
    const { validateVocab } = await import('../src/core/index.js');
    const real = validateVocab(loadStore(PACKAGE_ROOT));
    expect(real.filter((i) => i.severity === 'error')).toEqual([]);
    const w = real.filter((i) => i.severity === 'warning').map((i) => i.message).join('\n');
    expect(w).toMatch(/cmrr_current[^\n]*pending desk delta/);
    expect(w).toMatch(/shunt_offset_current[^\n]*pending desk delta/);
    // any other missing literal stays an error
    const text = readFileSync(path.join(PACKAGE_ROOT, 'sysml-models/models/datumleaf.sysml'), 'utf8');
    const tmp = path.join(mkdtempSync(path.join(tmpdir(), 'dl-')), 'm.sysml');
    writeFileSync(tmp, text.replace(/\bgain_error\s*;/, ''));
    const mod = validateVocab(loadStore(PACKAGE_ROOT), { sysmlPath: tmp });
    expect(mod.some((i) => i.severity === 'error' && /lacks literal gain_error/.test(i.message))).toBe(true);
    // once the literals are in the model there is no warning
    writeFileSync(tmp, text.replace(/(enum def PowerMonitorParameter\s*\{)/, '$1 cmrr_current; shunt_offset_current;'));
    expect(validateVocab(loadStore(PACKAGE_ROOT), { sysmlPath: tmp }).filter((i) => /pending desk delta/.test(i.message))).toEqual([]);
  });

  it('warns that a pending desk literal entry is stale once the model has the literal', async () => {
    const { validateVocab } = await import('../src/core/index.js');
    const stale = (o: Parameters<typeof validateVocab>[1] = {}) =>
      validateVocab(loadStore(PACKAGE_ROOT), o).filter((i) => /PENDING_DESK_LITERALS entry/.test(i.message));
    // today neither literal is in the export, so no entry is stale
    expect(stale()).toEqual([]);
    const text = readFileSync(path.join(PACKAGE_ROOT, 'sysml-models/models/datumleaf.sysml'), 'utf8');
    const tmp = path.join(mkdtempSync(path.join(tmpdir(), 'dl-')), 'm.sysml');
    dirs.push(path.dirname(tmp));
    writeFileSync(tmp, text.replace(/(enum def PowerMonitorParameter\s*\{)/, '$1 cmrr_current; shunt_offset_current;'));
    const issues = stale({ sysmlPath: tmp });
    expect(issues.every((i) => i.severity === 'warning')).toBe(true);
    const w = issues.map((i) => i.message).join('\n');
    expect(w).toMatch(/PowerMonitorParameter\.cmrr_current is stale/);
    expect(w).toMatch(/PowerMonitorParameter\.shunt_offset_current is stale/);
    expect(validateVocab(loadStore(PACKAGE_ROOT), { sysmlPath: tmp }).filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('warns about a pending desk literal entry that names no vocabulary entry', async () => {
    const { validateVocab } = await import('../src/core/index.js');
    const pendingDeskLiterals = {
      PowerMonitorParameter: ['cmrr_current', 'shunt_offset_current', 'gain_error'],
      NoSuchParameter: ['x'],
    };
    const issues = validateVocab(loadStore(PACKAGE_ROOT), { pendingDeskLiterals }).filter((i) => /PENDING_DESK_LITERALS entry/.test(i.message));
    expect(issues.every((i) => i.severity === 'warning')).toBe(true);
    const w = issues.map((i) => i.message).join('\n');
    expect(w).toMatch(/PowerMonitorParameter\.gain_error names no vocab entry pm\.gain_error/);
    expect(w).toMatch(/NoSuchParameter is not a vocabulary enum/);
    expect(w).not.toMatch(/cmrr_current|shunt_offset_current/);
    // an entry for another enum whose literal the model already has is stale
    const other = validateVocab(loadStore(PACKAGE_ROOT), { pendingDeskLiterals: { AdcParameter: ['gain_error'] } });
    expect(other.some((i) => i.severity === 'warning' && /AdcParameter\.gain_error is stale/.test(i.message))).toBe(true);
  });
});
