import {
  canonicalJson, conditionsKey, currentVersion, verifyChain,
  type ParamDef, type PartFile, type SpecRecord, type State, type Statistic,
} from '../core/index.js';
import {
  NOT_COVERED, ToolError, conditionMatch, matchParts, meetsState, partRecords, recordView, related, resolveParam,
  type Json, type View,
} from './view.js';

export interface AtConditions { [name: string]: { value: number; unit: string } }
export interface Common { min_state: State }

const STATS: Statistic[] = ['min', 'typ', 'max'];
const units = (v: View) => v.store.units;

function paramIds(v: View, tokens: string[] | undefined): { ids?: Set<string>; unknown: string[] } {
  if (!tokens?.length) return { unknown: [] };
  const ids = new Set<string>();
  const unknown: string[] = [];
  for (const t of tokens) {
    const p = resolveParam(v.store.params, t);
    if (p) ids.add(p.id);
    else unknown.push(t);
  }
  return { ids, unknown };
}

function atMatches(v: View, rec: SpecRecord, at?: AtConditions): Json | null {
  if (!at) return {};
  const res: Json = {};
  for (const [name, q] of Object.entries(at)) {
    const m = conditionMatch(units(v), rec, name, q);
    if (m === 'mismatch') return null;
    res[name] = m;
  }
  return res;
}

/** keep only one statistic in a record view's values (the other statistics become null) */
function onlyStat(out: Json, stat?: Statistic): Json {
  if (!stat) return out;
  const values = { ...out.values };
  for (const s of STATS) if (s !== stat) values[s] = null;
  return { ...out, values };
}

const partHead = (f: PartFile) => ({
  part_id: f.part.id, manufacturer: f.part.manufacturer, family: f.part.family, variants: f.part.variants ?? [], category: f.part.category, coverage: f.part.coverage, grades: f.part.grades,
});

export function resolvePart(v: View, a: { mpn?: string; family?: string; manufacturer?: string } & Common): Json {
  const q = a.mpn ?? a.family;
  if (!q) throw new ToolError('give mpn or family');
  const lcsc = /^c\d{3,}$/i.test(q.trim()) ? q.trim() : undefined;
  const found = lcsc ? [] : matchParts(v, q, a.manufacturer);
  const parts = found.map((f) => ({
    ...partHead(f),
    orderables: f.part.orderables.map((o) => ({ ...o, source: v.sources.get(o.citation.source_id)?.title ?? null })),
    record_count: partRecords(v, f, a.min_state).length,
    covered: f.part.coverage !== 'no_source' && f.records.length > 0,
    ...(f.part.coverage === 'no_source' ? { message: `${NOT_COVERED}: part shell without a source; no specifications are recorded` } : {}),
  }));
  return {
    query: q,
    parts,
    ...(parts.length ? {} : { message: NOT_COVERED }),
    ...(lcsc ? { alias_note: 'An LCSC code is only passed through to pcbparts; Datumleaf holds no distributor data and cannot map it. Resolve the MPN with jlc_get_part, then call resolve_part with it.' } : {}),
    related: related(found[0], q, lcsc),
  };
}

export function getSpecs(v: View, a: { part: string; grade?: string; parameters?: string[]; stat?: Statistic; at_conditions?: AtConditions } & Common): Json {
  const found = matchParts(v, a.part);
  const { ids, unknown } = paramIds(v, a.parameters);
  const results = found.map((f) => {
    const recs = partRecords(v, f, a.min_state)
      .filter(({ rec }) => (!a.grade || rec.grade === a.grade || rec.grade === null) && (!ids || ids.has(rec.parameter.id)) && (!a.stat || rec.values[a.stat]))
      .flatMap(({ rec, out }) => {
        const cm = atMatches(v, rec, a.at_conditions);
        return cm ? [{ ...onlyStat(out, a.stat), ...(a.at_conditions ? { condition_match: cm } : {}) }] : [];
      });
    return { ...partHead(f), records: recs, ...(recs.length ? {} : { message: f.part.coverage === 'no_source' ? `${NOT_COVERED}: part shell without a source` : `${NOT_COVERED}: no record matches these filters at min_state ${a.min_state}` }) };
  });
  return { query: a.part, results, ...(found.length ? {} : { message: NOT_COVERED }), ...(unknown.length ? { unknown_parameters: unknown } : {}), related: related(found[0], a.part) };
}

function shown(v: View, rec: SpecRecord, p: ParamDef | undefined): Json {
  const out: Json = {};
  for (const s of STATS) {
    const q = rec.values[s];
    if (!q) { out[s] = null; continue; }
    const unit = p?.preferred_unit && v.store.units.has(p.preferred_unit) && v.store.units.get(p.preferred_unit)!.dimension === v.store.units.get(q.unit_ucum)?.dimension ? p.preferred_unit : q.unit_ucum;
    out[s] = { value: v.store.units.fromSI(q.si_value, unit) ?? q.value, unit };
  }
  return out;
}

function effective(rec: SpecRecord): Record<string, any> {
  return { ...rec.conditions.table_defaults, ...rec.conditions.row };
}

export function compareParts(v: View, a: { parts: string[]; parameters: string[]; at_conditions?: AtConditions; stat?: Statistic } & Common): Json {
  const tables = a.parameters.map((token) => {
    const p = resolveParam(v.store.params, token);
    if (!p) return { parameter: token, error: 'unknown parameter (see list_parameters)' };
    const rows: Json[] = [];
    const cells: Json[] = [];
    for (const q of a.parts) {
      const files = matchParts(v, q);
      if (!files.length) { cells.push({ part: q, covered: false, message: NOT_COVERED }); continue; }
      for (const f of files) {
        const recs = partRecords(v, f, a.min_state).filter(({ rec }) => rec.parameter.id === p.id && (!a.stat || rec.values[a.stat]));
        const kept = recs.flatMap(({ rec, out }) => {
          const cm = atMatches(v, rec, a.at_conditions);
          return cm ? [{ rec, out, cm }] : [];
        });
        if (!kept.length) { cells.push({ part: f.part.id, covered: false, message: f.part.coverage === 'no_source' ? `${NOT_COVERED}: part shell without a source` : `${NOT_COVERED}: no ${p.id} record at these filters` }); continue; }
        for (const { rec, out, cm } of kept) {
          rows.push({
            part_id: f.part.id, grade: rec.grade, spec_id: rec.spec_id, state: out.state, disputed: out.disputed,
            values: shown(v, rec, p), limit_kind: rec.values.limit_kind, measure: rec.values.measure ?? null,
            conditions: { stated: effective(rec), by_statistic: rec.conditions.by_statistic_overrides, text: rec.conditions.condition_text },
            source: `${out.source?.document_id ?? rec.citation.source_id} p.${rec.citation.pdf_page}`,
            ...(a.at_conditions ? { condition_match: cm } : {}),
          });
        }
      }
    }
    // flag what makes the rows incomparable instead of hiding it
    const flags: string[] = [];
    const recOf = (r: Json) => v.store.parts.flatMap((f) => f.data.records).find((x) => x.spec_id === r.spec_id)!;
    if (rows.length > 1) {
      const base = recOf(rows[0]);
      for (const r of rows.slice(1)) {
        const rec = recOf(r);
        const names = new Set([...Object.keys(effective(base)), ...Object.keys(effective(rec))]);
        const differing = [...names].filter((n) => conditionsKey({ table_defaults: { [n]: effective(base)[n] ?? null }, row: {}, by_statistic_overrides: {} }, units(v)) !== conditionsKey({ table_defaults: { [n]: effective(rec)[n] ?? null }, row: {}, by_statistic_overrides: {} }, units(v)));
        if (differing.length) flags.push(`conditions differ between ${rows[0].spec_id} and ${r.spec_id}: ${differing.join(', ')}`);
        if (canonicalJson(base.conditions.by_statistic_overrides) !== canonicalJson(rec.conditions.by_statistic_overrides)) flags.push(`per-statistic conditions differ between ${rows[0].spec_id} and ${r.spec_id}`);
        if ((base.values.measure ?? null) !== (rec.values.measure ?? null)) flags.push(`measure differs (${base.values.measure ?? 'none'} vs ${rec.values.measure ?? 'none'}); not comparable`);
        if (canonicalJson(base.values.limit_kind) !== canonicalJson(rec.values.limit_kind)) flags.push(`limit kinds differ (${canonicalJson(base.values.limit_kind)} vs ${canonicalJson(rec.values.limit_kind)}); a typical value is not a guarantee`);
        if (base.grade !== rec.grade) flags.push(`grades differ (${base.grade ?? 'all'} vs ${rec.grade ?? 'all'})`);
        if (base.citation.sha256 !== rec.citation.sha256) flags.push(`different source files (${base.citation.source_id} vs ${rec.citation.source_id})`);
      }
    }
    const incomparable = flags.some((f) => /^(conditions|per-statistic|measure)/.test(f));
    return { parameter: p.id, preferred_unit: p.preferred_unit, comparable: rows.length > 1 && !incomparable, rows, not_covered: cells, flags };
  });
  return { tables, related: related(matchParts(v, a.parts[0] ?? '')[0], a.parts[0]) };
}

const OPS: Record<string, (x: number, y: number) => boolean> = {
  '<': (x, y) => x < y, '<=': (x, y) => x <= y, '>': (x, y) => x > y, '>=': (x, y) => x >= y, '=': (x, y) => Math.abs(x - y) <= 1e-9 * Math.max(Math.abs(x), Math.abs(y)),
};

export interface Filter { parameter: string; op: '<' | '<=' | '>' | '>=' | '='; value: number; unit: string; stat?: Statistic }

export function searchBySpec(v: View, a: { family?: string; filters: Filter[]; verified_only?: boolean } & Common): Json {
  const min: State = a.verified_only ? 'verified' : a.min_state;
  const resolved = a.filters.map((f) => {
    const p = resolveParam(v.store.params, f.parameter);
    if (!p) throw new ToolError(`unknown parameter ${f.parameter}`);
    const bound = units(v).toSI(f.value, f.unit);
    if (!bound) throw new ToolError(`unknown unit ${f.unit}`);
    if (bound.dimension !== p.dimension) throw new ToolError(`unit ${f.unit} has dimension ${bound.dimension}; ${p.id} needs ${p.dimension}`);
    return { f, p, si: bound.si_value, stat: f.stat ?? (f.op === '>' || f.op === '>=' ? 'min' : 'max') as Statistic };
  });
  const files = a.family ? matchParts(v, a.family) : v.store.parts.map((p) => p.data);
  const matches: Json[] = [];
  for (const file of files) {
    const recs = partRecords(v, file, min);
    const grades = new Set<string>(recs.map(({ rec }) => rec.grade ?? 'all'));
    for (const g of grades) {
      const satisfying: Json[] = [];
      let all = true;
      for (const r of resolved) {
        const hit = recs.find(({ rec }) => rec.parameter.id === r.p.id && (rec.grade === null || (rec.grade ?? 'all') === g) && rec.values[r.stat] && OPS[r.f.op](rec.values[r.stat]!.si_value, r.si));
        if (!hit) { all = false; break; }
        satisfying.push({ filter: `${r.f.parameter} ${r.stat} ${r.f.op} ${r.f.value} ${r.f.unit}`, limit_kind: hit.rec.values.limit_kind[r.stat] ?? null, record: onlyStat(hit.out, r.stat) });
      }
      if (all) matches.push({ ...partHead(file), grade: g, satisfying_records: satisfying });
    }
  }
  return {
    filters: a.filters, min_state: min, matches,
    ...(matches.length ? {} : { message: `${NOT_COVERED}: no part with a record at min_state ${min} meets every filter` }),
    note: 'A match means the cited record satisfies the bound. Check limit_kind: a typical value is not a guarantee. Semantic search for candidates stays in pcbparts.',
    related: related(files[0], a.family),
  };
}

function findRecord(v: View, specId: string): { file: PartFile; rec: SpecRecord } | undefined {
  for (const f of v.store.parts) {
    const rec = f.data.records.find((r) => r.spec_id === specId);
    if (rec) return { file: f.data, rec };
  }
  return undefined;
}

function need(v: View, specId: string, min: State) {
  const hit = findRecord(v, specId);
  if (!hit) throw new ToolError(`${NOT_COVERED}: unknown spec_id ${specId}`);
  const out = recordView(v, hit.file, hit.rec);
  if (!meetsState(out.state, min)) throw new ToolError(`${specId} is ${out.state}, below min_state ${min}`);
  return { ...hit, out };
}

export function cite(v: View, a: { spec_id: string } & Common): Json {
  const { file, rec, out } = need(v, a.spec_id, a.min_state);
  const src = v.sources.get(rec.citation.source_id);
  const c = rec.citation;
  const page = c.printed_page !== undefined && c.printed_page !== null ? `PDF page ${c.pdf_page} (printed ${c.printed_page})` : `PDF page ${c.pdf_page}`;
  return {
    spec_id: rec.spec_id, state: out.state, disputed: out.disputed, confidence: out.confidence,
    citation_text: `${src?.manufacturer ?? file.part.manufacturer}, "${src?.title ?? c.source_id}", ${src?.revision ?? ''}${src?.doc_date ? ` (${src.doc_date})` : ''}, ${page}, ${c.table_id}, row "${c.row_label}"`,
    citation: c,
    source: src ? { document_id: src.document_id, url: src.url, revision: src.revision, sha256: src.sha256 } : null,
    how_to_check: [
      `Get the file from the manufacturer's own site${src ? ` (${src.url})` : ''}; Datumleaf does not store or serve it.`,
      `sha256sum of the file must equal ${c.sha256}; a different hash is a different revision.`,
      `Open ${page}, find "${c.table_id}", row "${c.row_label}", and compare the value and its conditions.`,
      'Then call check_record with your own reading. The manufacturer datasheet governs.',
    ],
    related: related(file),
  };
}

export function listParameters(v: View, a: { family?: string; domain?: string } & Common): Json {
  const files = a.family ? matchParts(v, a.family) : v.store.parts.map((p) => p.data);
  if (a.family && !files.length) return { message: NOT_COVERED, parameters: [], related: related(undefined, a.family) };
  const domains = a.family ? new Set(files.flatMap((f) => [{ vref: 'vref', adc: 'adc', power_monitor: 'pm' }[f.part.category], 'common'])) : undefined;
  const params = [...v.store.params.values()].filter((p) => (!domains || domains.has(p.domain)) && (!a.domain || p.domain === a.domain));
  return {
    parameters: params.map((p) => ({
      id: p.id, name: p.name, description: p.description, dimension: p.dimension, preferred_unit: p.preferred_unit, allowed_units: p.allowed_units, aliases: p.aliases, statistics: p.statistics,
      ...(p.symmetric_allowed ? { symmetric_allowed: true } : {}), ...(p.measures ? { measures: p.measures } : {}), ...(p.scales_with ? { scales_with: p.scales_with } : {}),
      parts_with_records: files.filter((f) => partRecords(v, f, a.min_state).some(({ rec }) => rec.parameter.id === p.id)).map((f) => f.part.id),
    })),
    related: related(files[0], a.family),
  };
}

export function getSource(v: View, a: { document_id: string } & Common): Json {
  const s = v.sources.get(a.document_id);
  if (!s) throw new ToolError(`${NOT_COVERED}: unknown document_id ${a.document_id}`);
  const att = v.R.attestors.get(s.sha256) ?? new Set<string>();
  const byState: Record<string, number> = { extracted: 0, checked: 0, verified: 0 };
  let disputed = 0;
  for (const f of v.store.parts) {
    for (const { rec, out } of partRecords(v, f.data, a.min_state)) {
      if (rec.citation.source_id !== s.document_id) continue;
      byState[out.state]++;
      if (out.disputed) disputed++;
    }
  }
  const { attestations: _a, ...meta } = s;
  return {
    ...meta, status: s.status ?? 'current',
    attestation_count: att.size, hash_consensus: att.size >= 2,
    verification_coverage: { records_citing_by_state: byState, disputed_records: disputed },
    licence_note: 'Datumleaf stores metadata and facts only, never the file. The datasheet is the manufacturer\'s document; follow its licence. The dataset is CC0 and carries no warranty; the manufacturer datasheet governs.',
    related: related(),
  };
}

export function explainDiscrepancy(v: View, a: { spec_id: string } & Common): Json {
  const { file, rec, out } = need(v, a.spec_id, a.min_state);
  const cur = currentVersion(v.R, rec.spec_id);
  const same = (r: SpecRecord) => r.spec_id !== rec.spec_id && r.parameter.id === rec.parameter.id;
  const others = file.records.filter(same).map((o) => {
    const differs: string[] = [];
    const key = (r: SpecRecord) => canonicalJson(STATS.map((s) => (r.values[s] ? Number(r.values[s]!.si_value.toPrecision(9)) : null)));
    if (key(o) !== key(rec)) differs.push('values');
    if (conditionsKey(o.conditions, units(v)) !== conditionsKey(rec.conditions, units(v))) differs.push('conditions');
    if (o.citation.sha256 !== rec.citation.sha256) differs.push('source_revision');
    if (o.grade !== rec.grade) differs.push('grade');
    return { ...recordView(v, file, o), differs_in: differs };
  }).filter((o) => o.differs_in.length);
  const srcs = [...v.sources.values()].filter((s) => s.url === v.sources.get(rec.citation.source_id)?.url && s.document_id !== rec.citation.source_id);
  return {
    record: out,
    datasheet_notes: rec.notes,
    condition_text_as_printed: rec.conditions.condition_text,
    other_records: others,
    other_revisions_of_this_document: srcs.map((s) => ({ document_id: s.document_id, revision: s.revision, sha256: s.sha256, status: s.status ?? 'current' })),
    source_status: v.sources.get(rec.citation.source_id)?.status ?? 'current',
    dissenting_checks: (cur?.checks ?? []).filter((c) => c.verdict === 'mismatch').map((c) => ({ audit_id: c.seq, operator_id: c.principal.operator_id, counted: c.counted, resolved: c.resolved, reasons: c.reasons })),
    disputes: (cur?.disputes ?? []).map((d) => ({ audit_id: d.seq, operator_id: d.principal.operator_id, resolved: d.resolved })),
    related: related(file),
  };
}

export function getHistory(v: View, a: { spec_id: string } & Common): Json {
  const { file } = need(v, a.spec_id, a.min_state);
  const refs = new Set<number>();
  const mine = v.store.events.filter((e) => {
    const p = e.payload ?? {};
    const hit = p.spec_id === a.spec_id || p.target?.spec_id === a.spec_id;
    if (hit) refs.add(e.seq);
    return hit || (e.type === 'resolve' && refs.has(p.ref));
  });
  const chain = verifyChain(v.store.events);
  return {
    spec_id: a.spec_id,
    chain_intact: chain.length === 0,
    ...(chain.length ? { chain_errors: chain } : {}),
    events: mine.map((e) => ({
      audit_id: e.seq, ts: e.ts, type: e.type, hash: e.hash,
      principal: { operator_id: e.principal.operator_id, run_id: e.principal.run_id, agent_label: e.principal.agent_attestation?.agent_label, model_family: e.principal.agent_attestation?.model_family, client_version: e.principal.agent_attestation?.client_version },
      ...(e.idempotency_key ? { idempotency_key: e.idempotency_key } : {}),
      summary: summarise(e),
    })),
    related: related(file),
  };
}

function summarise(e: { type: string; payload: any }): Json {
  const p = e.payload ?? {};
  switch (e.type) {
    case 'create': case 'edit': case 'revert':
      return { version: p.record?.version, ...(p.base_version !== undefined ? { base_version: p.base_version } : {}), ...(p.restore_version ? { restore_version: p.restore_version, reason: p.reason } : {}), ...(p.rationale ? { rationale: p.rationale } : {}) };
    case 'check': return { record_version: p.record_version, mode: p.mode, ...(p.note ? { note: p.note } : {}) };
    case 'verify': return { record_version: p.record_version, ...(p.justification ? { justification: p.justification } : {}) };
    case 'dispute': return { reason: p.reason, ...(p.target?.record_version ? { record_version: p.target.record_version } : {}) };
    case 'resolve': return { ref: p.ref, outcome: p.outcome, ...(p.reason ? { reason: p.reason } : {}) };
    default: return {};
  }
}
