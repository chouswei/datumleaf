import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REC0, REC1100, bob, carol, checkArgs, connect, ids, makeStore } from './fixtures/store.js';
import { TOOL_NAMES } from '../src/server/server.js';
import { citation } from './fixtures/factory.js';

let dir: string;
let s: Awaited<ReturnType<typeof connect>>;
beforeEach(async () => {
  dir = makeStore();
  s = await connect(dir);
});
afterEach(() => s.close());

const pcbparts = (r: any) => r.related.pcbparts.map((x: any) => x.tool);

describe('server surface', () => {
  it('lists exactly the 9 read and 7 write tools', async () => {
    const names = (await s.client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...TOOL_NAMES].sort());
    expect(names).toHaveLength(16);
  });
});

describe('resolve_part', () => {
  it('resolves an MPN (any case) to the part, grade map with source, and names the pcbparts calls', async () => {
    const r = await s.call('resolve_part', { mpn: 'ex1000-h' });
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]).toMatchObject({ part_id: 'ex.ex1000', family: 'EX1000', coverage: 'partial', covered: true, record_count: 1 });
    expect(r.parts[0].orderables[0]).toMatchObject({ mpn: 'EX1000-H', grade: 'high' });
    expect(r.parts[0].orderables[0].source).toMatch(/fake test datasheet/);
    expect(pcbparts(r)).toEqual(['jlc_get_part', 'part_lifecycle', 'board_search']);
    expect(r.related.pcbparts[0].arguments).toMatchObject({ mpn: 'EX1000-H', manufacturer: 'Example Corp' });
  });
  it('answers "not covered" for a no_source shell, an unknown part, and passes an LCSC code through', async () => {
    const shell = await s.call('resolve_part', { family: 'EX2000' });
    expect(shell.parts[0]).toMatchObject({ coverage: 'no_source', covered: false });
    expect(shell.parts[0].message).toMatch(/not covered/);
    expect((await s.call('resolve_part', { mpn: 'NOPE-1' })).message).toBe('not covered');
    const lcsc = await s.call('resolve_part', { mpn: 'C12345' });
    expect(lcsc.parts).toEqual([]);
    expect(lcsc.related.pcbparts[0].arguments).toEqual({ lcsc_code: 'C12345' });
  });
});

describe('get_specs', () => {
  it('returns records with state, disputed overlay and confidence, and honours parameter aliases and stat', async () => {
    const r = await s.call('get_specs', { part: 'EX1000', parameters: ['tempco'], stat: 'max' });
    const rec = r.results[0].records[0];
    expect(rec).toMatchObject({ spec_id: REC0.spec_id, state: 'extracted', disputed: false, grade: 'high' });
    expect(rec.confidence).toMatchObject({ independent_checks: 0, operators: [], model_families: [], hash_consensus: false, author_operator: 'seed' });
    expect(rec.values.typ).toBeNull(); // stat filter keeps only max
    expect(rec.values.max.value).toBe(3);
    expect(rec.citation).toMatchObject({ pdf_page: 4, table_id: 'Table 5 Fake Electrical Characteristics' });
    expect(pcbparts(r)).toContain('board_search');
  });
  it('filters by at_conditions and by min_state, and says "not covered" instead of returning nothing silently', async () => {
    const at85 = await s.call('get_specs', { part: 'EX1000', at_conditions: { ambient_temperature: { value: 85, unit: 'Cel' } } });
    expect(at85.results[0].records).toEqual([]);
    expect(at85.results[0].message).toMatch(/not covered/);
    const at25 = await s.call('get_specs', { part: 'EX1000', at_conditions: { ambient_temperature: { value: 298.15, unit: 'K' } } });
    expect(at25.results[0].records[0].condition_match).toEqual({ ambient_temperature: 'match' }); // unit-normalised
    const unspec = await s.call('get_specs', { part: 'EX1000', at_conditions: { supply_voltage: { value: 5, unit: 'V' } } });
    expect(unspec.results[0].records[0].condition_match).toEqual({ supply_voltage: 'unspecified' });
    expect((await s.call('get_specs', { part: 'EX1000', min_state: 'verified' })).results[0].message).toMatch(/not covered/);
    expect((await s.call('get_specs', { part: 'EX2000' })).results[0].message).toMatch(/not covered/);
    expect((await s.call('get_specs', { part: 'ZZ9' })).message).toBe('not covered');
  });
  it('never returns distributor data', async () => {
    const text = JSON.stringify(await s.call('get_specs', { part: 'EX1000' }));
    expect(text.match(/"(price|stock|lifecycle|lcsc|digikey|mouser)[a-z_]*":/i)?.[0]).toBeUndefined();
  });
});

describe('compare_parts', () => {
  it('aligns the rows and flags different conditions instead of hiding them', async () => {
    const r = await s.call('compare_parts', { parts: ['EX1000', 'EX1100', 'EX2000', 'ZZ9'], parameters: ['vref.tempco'] });
    const t = r.tables[0];
    expect(t.rows.map((x: any) => x.part_id)).toEqual(['ex.ex1000', 'ex.ex1100']);
    expect(t.comparable).toBe(false);
    expect(t.flags.join()).toMatch(/conditions differ.*ambient_temperature/);
    expect(t.rows[0].values.max).toEqual({ value: 3, unit: '[ppm]/Cel' });
    expect(t.not_covered.map((c: any) => c.part).sort()).toEqual(['ZZ9', 'ex.ex2000']);
  });
  it('is comparable when the conditions agree, and reports parts that miss the asked-for condition', async () => {
    const r = await s.call('compare_parts', { parts: ['EX1000', 'EX1100'], parameters: ['tempco'], at_conditions: { ambient_temperature: { value: 25, unit: 'Cel' } } });
    expect(r.tables[0].rows).toHaveLength(1);
    expect(r.tables[0].not_covered[0].part).toBe('ex.ex1100');
    expect((await s.call('compare_parts', { parts: ['EX1000'], parameters: ['nope'] })).tables[0].error).toMatch(/unknown parameter/);
  });
});

describe('search_by_spec', () => {
  it('matches a bound after unit normalisation and returns the satisfying record', async () => {
    const ppm = await s.call('search_by_spec', { filters: [{ parameter: 'vref.tempco', op: '<=', value: 3.5, unit: '[ppm]/Cel' }] });
    expect(ppm.matches.map((m: any) => m.part_id)).toEqual(['ex.ex1000']);
    expect(ppm.matches[0].satisfying_records[0]).toMatchObject({ limit_kind: 'guaranteed' });
    expect(ppm.matches[0].satisfying_records[0].record.spec_id).toBe(REC0.spec_id);
    const pct = await s.call('search_by_spec', { family: 'EX1000', filters: [{ parameter: 'tempco', op: '<=', value: 0.00035, unit: '%/Cel' }] }); // 3.5 ppm/Cel
    expect(pct.matches).toHaveLength(1);
    const both = await s.call('search_by_spec', { filters: [{ parameter: 'vref.tempco', op: '<=', value: 6, unit: '[ppm]/Cel' }] });
    expect(both.matches.map((m: any) => m.part_id).sort()).toEqual(['ex.ex1000', 'ex.ex1100']);
  });
  it('finds nothing above the bound, nothing for verified_only, and rejects a unit of the wrong dimension', async () => {
    expect((await s.call('search_by_spec', { filters: [{ parameter: 'vref.tempco', op: '<', value: 2, unit: '[ppm]/Cel' }] })).message).toMatch(/not covered/);
    expect((await s.call('search_by_spec', { verified_only: true, filters: [{ parameter: 'vref.tempco', op: '<=', value: 9, unit: '[ppm]/Cel' }] })).matches).toEqual([]);
    const bad = await s.call('search_by_spec', { filters: [{ parameter: 'vref.tempco', op: '<', value: 1, unit: 'V' }] });
    expect(bad.error).toMatch(/dimension/);
  });
});

describe('cite, list_parameters, get_source', () => {
  it('formats a citation with the page, table, row, sha256 and how to check it', async () => {
    const r = await s.call('cite', { spec_id: REC0.spec_id });
    expect(r.citation_text).toMatch(/Example Corp.*PDF page 4.*Table 5 Fake Electrical Characteristics.*Fake drift, high grade/);
    expect(r.citation.sha256).toBe(REC0.citation.sha256);
    expect(r.how_to_check.join('\n')).toContain(REC0.citation.sha256);
    expect(r.state).toBe('extracted');
    expect((await s.call('cite', { spec_id: 'ex.nope/all/vref.tempco/x@abc123' })).error).toMatch(/not covered/);
  });
  it('lists the vocabulary for a family with the parts that have records', async () => {
    const r = await s.call('list_parameters', { family: 'EX1000' });
    const tempco = r.parameters.find((p: any) => p.id === 'vref.tempco');
    expect(tempco.parts_with_records).toEqual(['ex.ex1000']);
    expect(tempco.preferred_unit).toBeTruthy();
    expect(r.parameters.some((p: any) => p.id.startsWith('adc.'))).toBe(false); // vref part: vref + common only
    const all = await s.call('list_parameters', { domain: 'vref' });
    expect(all.parameters.find((p: any) => p.id === 'vref.tempco').parts_with_records.sort()).toEqual(['ex.ex1000', 'ex.ex1100']);
  });
  it('describes a source with attestation count, hash consensus and verification coverage', async () => {
    const r = await s.call('get_source', { document_id: 'ex-ds-1' });
    expect(r).toMatchObject({ document_id: 'ex-ds-1', sha256: REC0.citation.sha256, attestation_count: 1, hash_consensus: false, status: 'current' });
    expect(r.verification_coverage.records_citing_by_state).toEqual({ extracted: 2, checked: 0, verified: 0 });
    expect(r.licence_note).toMatch(/never the file/);
    expect(JSON.stringify(r)).not.toContain('attestations');
    expect((await s.call('get_source', { document_id: 'nope' })).error).toMatch(/not covered/);
  });
});

describe('explain_discrepancy and get_history', () => {
  it('lists other records that disagree, the dissent and the notes', async () => {
    // a second record for the same part and parameter at 85 Cel, then a dissenting check on the first
    const created = await s.call('edit_spec', {
      part_id: 'ex.ex1000', parameter_id: 'vref.tempco', grade: 'high', condition_summary: 'ta85', base_version: 0, citation: citation({ row_label: 'Fake drift at 85 C' }),
      change: { values: { max: { value: 5, unit: '[ppm]/Cel' }, limit_kind: { max: 'guaranteed' } }, conditions: { table_defaults: { ambient_temperature: { value: 85, unit: 'Cel' } }, condition_text: 'TA = 85 C (fake)' }, notes: ['shown for the hot corner'] },
      ...ids(bob),
    });
    // unit_ucum is the stored field name in conditions; value+unit above is rejected by the schema, so redo it correctly
    expect(created.ok).toBe(false);
    const ok = await s.call('edit_spec', {
      part_id: 'ex.ex1000', parameter_id: 'vref.tempco', grade: 'high', condition_summary: 'ta85', base_version: 0, citation: citation({ row_label: 'Fake drift at 85 C' }),
      change: { values: { max: { value: 5, unit: '[ppm]/Cel' }, limit_kind: { max: 'guaranteed' } }, conditions: { table_defaults: { ambient_temperature: { value: 85, unit_ucum: 'Cel' } }, condition_text: 'TA = 85 C (fake)' }, notes: ['shown for the hot corner'] },
      ...ids(bob),
    });
    expect(ok.ok).toBe(true);
    await s.call('check_record', checkArgs(carol, { mode: 'mismatch', note: 'I read 2.9', re_extracted: { values: { typ: { value: 2.9, unit: '[ppm]/Cel' }, max: { value: 3, unit: '[ppm]/Cel' } }, conditions: REC0.conditions } }));
    const r = await s.call('explain_discrepancy', { spec_id: REC0.spec_id });
    expect(r.record.disputed).toBe(true);
    expect(r.other_records).toHaveLength(1);
    expect(r.other_records[0].differs_in).toEqual(expect.arrayContaining(['values', 'conditions']));
    expect(r.other_records[0].notes).toEqual(['shown for the hot corner']);
    expect(r.dissenting_checks[0]).toMatchObject({ operator_id: 'carol', counted: true, resolved: false });
    expect(r.condition_text_as_printed).toBe('TA = 25 C (fake)');
  });
  it('returns the ordered audit events of a record with the chain status and the principal', async () => {
    await s.call('check_record', checkArgs(bob));
    const r = await s.call('get_history', { spec_id: REC0.spec_id });
    expect(r.chain_intact).toBe(true);
    expect(r.events.map((e: any) => e.type)).toEqual(['create', 'check']);
    expect(r.events[0].principal).toMatchObject({ operator_id: 'seed', model_family: 'claude' });
    expect(r.events[1]).toMatchObject({ audit_id: 4, summary: { mode: 'check', record_version: 1 } });
    expect(r.events[1].hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await s.call('get_history', { spec_id: REC0.spec_id, min_state: 'verified' })).error).toMatch(/below min_state/);
  });
});

describe('unused fixture', () => {
  it('keeps REC1100 in the fake store', () => expect(REC1100.spec_id).toContain('ex.ex1100'));
});
