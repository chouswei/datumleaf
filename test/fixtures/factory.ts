// Fake test data only: manufacturer "Example Corp", host example.com. Never real specs.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  PACKAGE_ROOT, chain as coreChain, conditionsHash, loadStore, replay, versionDisputed, versionState,
  type EventBody, type HistoryEvent, type PartFile, type Principal, type ReplayContext, type Source, type SpecRecord, type Trust,
} from '../../src/core/index.js';

import { keyIdFor, nameOfKeyId, operatorEntries, operatorOf, signerFor, testRegistry } from './keys.js';

export const SHA = 'a'.repeat(64);
export const SHA2 = 'b'.repeat(64);
const base = loadStore(PACKAGE_ROOT);

/** `name` is a key name: "bob" or "bob#2" (a second key of operator bob). Operator and credential come from the key. */
export function principal(name: string, family = 'claude', run = `run-${name}`): Principal {
  const op = operatorOf(name);
  return {
    operator_id: op,
    credential: `key:${keyIdFor(name)}`,
    run_id: run,
    agent_attestation: { operator_id: op, agent_label: `agent-${name}`, model_family: family, model_id: `${family}-test`, client_version: '0.0.0', run_id: run, accessed_pdf_sha256: SHA },
  };
}

/** chain() that signs each event with the key its principal's credential names (all test keys are in testRegistry) */
export function chain(bodies: EventBody[], start?: HistoryEvent): HistoryEvent[] {
  return coreChain(bodies, start, (b) => {
    const m = /^key:([0-9a-f]{64})$/.exec(b.principal.credential);
    if (!m) throw new Error(`test principal without a key credential: ${b.principal.operator_id}`);
    return signerFor(nameOfKeyId(m[1]));
  });
}

export const alice = principal('alice');
export const bob = principal('bob', 'gpt');
export const carol = principal('carol', 'gemini');
export const dave = principal('dave', 'claude');

export function ctx(trust: Partial<Trust> = {}, sources: Pick<Source, 'sha256' | 'authoritative'>[] = []): ReplayContext {
  return { units: base.units, policy: base.policy, trust: { maintainers: [], trusted_operators: [], ...trust }, registry: testRegistry(), sources };
}

export function source(over: Partial<Source> = {}): Source {
  return {
    document_id: 'ex-ds-1', url: 'https://www.example.com/ds/ex1000.pdf', manufacturer: 'Example Corp', title: 'EX1000 fake test datasheet',
    document_type: 'datasheet', revision: 'Rev. A (fake)', doc_date: '2026-01-01', sha256: SHA, byte_size: 1000, page_count: 10,
    attestations: [], authoritative: false, ...over,
  };
}

export function citation(over: Record<string, unknown> = {}) {
  return { source_id: 'ex-ds-1', sha256: SHA, pdf_page: 4, table_id: 'Table 5 Fake Electrical Characteristics', row_label: 'Fake drift, high grade', ...over } as any;
}

const conditions = () => ({ table_defaults: { ambient_temperature: { value: 25, unit_ucum: 'Cel' } }, row: {}, by_statistic_overrides: {}, condition_text: 'TA = 25 C (fake)' });

export function part(over: Partial<PartFile['part']> = {}): PartFile['part'] {
  return {
    id: 'ex.ex1000', manufacturer: 'Example Corp', manufacturer_slug: 'ex', family: 'EX1000', category: 'vref', coverage: 'partial',
    grades: [{ id: 'high', name: 'High' }], orderables: [{ mpn: 'EX1000-H', grade: 'high', citation: citation({ row_label: 'Fake ordering table' }) }], ...over,
  };
}

export function record(over: Partial<SpecRecord> = {}, principalOver: Principal = alice): SpecRecord {
  const c = conditions();
  const r: SpecRecord = {
    spec_id: `ex.ex1000/high/vref.tempco/ta25@${conditionsHash(c)}`, version: 1, state: 'extracted', grade: 'high',
    parameter: { id: 'vref.tempco', symbol_in_datasheet: 'dV/dT' },
    values: {
      min: null,
      typ: { value: 2.5, unit_ucum: '[ppm]/Cel', si_value: 2.5e-6, si_unit: '1/K' },
      max: { value: 3, unit_ucum: '[ppm]/Cel', si_value: 3e-6, si_unit: '1/K' },
      symmetric: false, limit_kind: { typ: 'typical', max: 'guaranteed' },
    },
    conditions: c, citation: citation(), provenance: { extracted_by: principalOver }, notes: [], supersedes: null,
  };
  return { ...r, ...over };
}

export const stripState = (r: SpecRecord) => { const { state: _s, disputed: _d, ...rest } = r; return rest; };

/** audit bodies */
export const addSource = (p: Principal, sha = SHA): EventBody => ({ type: 'add_source', principal: p, payload: { document_id: 'ex-ds-1', sha256: sha } });
export const create = (p: Principal, rec = record({}, p)): EventBody => ({ type: 'create', principal: p, payload: { spec_id: rec.spec_id, record: stripState(rec) } });
export const edit = (p: Principal, rec: SpecRecord, baseVersion: number): EventBody => ({ type: 'edit', principal: p, payload: { spec_id: rec.spec_id, base_version: baseVersion, record: stripState({ ...rec, version: baseVersion + 1 }) } });
export function checkBody(p: Principal, rec: SpecRecord, o: { mode?: 'check' | 'mismatch'; typ?: number; version?: number; pdf_page?: number; sha?: string } = {}): EventBody {
  const values = JSON.parse(JSON.stringify(rec.values));
  if (o.typ !== undefined) values.typ = { value: o.typ, unit_ucum: '[ppm]/Cel', si_value: o.typ * 1e-6, si_unit: '1/K' };
  return {
    type: 'check', principal: p,
    payload: {
      spec_id: rec.spec_id, record_version: o.version ?? 1, mode: o.mode ?? 'check',
      re_extracted: { values, conditions: rec.conditions },
      citation: { source_id: 'ex-ds-1', sha256: o.sha ?? SHA, pdf_page: o.pdf_page ?? rec.citation.pdf_page, table_id: rec.citation.table_id, row_label: rec.citation.row_label },
    },
  };
}
export const verify = (p: Principal, rec: SpecRecord, version = 1): EventBody => ({ type: 'verify', principal: p, payload: { spec_id: rec.spec_id, record_version: version } });

export const rec0 = record();

export function run(bodies: EventBody[], c: ReplayContext = ctx()) {
  const events = chain(bodies);
  const R = replay(events, c);
  const v = R.versions.get(rec0.spec_id);
  return { events, R, versions: v ?? [], cur: v?.[v.length - 1], state: v?.length ? versionState(v[v.length - 1]) : undefined, disputed: v?.length ? versionDisputed(v[v.length - 1]) : undefined };
}

/** Write a minimal repo (data only; vocab, schema and config fall back to the package) and return its root. */
export function writeRepo(dir: string, o: { sources?: Source[]; part?: PartFile['part']; records?: SpecRecord[]; events?: HistoryEvent[]; trust?: Partial<Trust> }) {
  const w = (rel: string, data: unknown) => {
    const p = path.join(dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 1) + '\n');
  };
  for (const s of o.sources ?? [source()]) w(`data/sources/${s.document_id}.json`, s);
  const pt = o.part ?? part();
  w(`data/parts/${pt.manufacturer_slug}/${pt.id.split('.').slice(1).join('.')}.json`, { schema_version: '0.1', part: pt, records: o.records ?? [] } satisfies PartFile);
  w('data/history/audit.jsonl', (o.events ?? []).map((e) => JSON.stringify(e)).join('\n') + (o.events?.length ? '\n' : ''));
  w('config/operators.json', { operators: operatorEntries() });
  if (o.trust) w('config/trust.json', { maintainers: [], trusted_operators: [], ...o.trust });
  return dir;
}
