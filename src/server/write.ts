import {
  classifyHost, compareReading, conditionsHash, credentialOf, currentVersion, evaluateVerify, isMaintainer, isTrusted, loadRegistry, loadSignerFile, openItems, RESOLUTION_KINDS, stateView, validateCitation,
  type AgentAttestation, type ResolutionKind, type Citation, type Conditions, type PartFile, type Principal, type Quantity, type Signer, type Source, type SpecRecord, type Statistic, type UnitTable, type VersionInfo,
} from '../core/index.js';
import { applyPlan, reject, replayOf, serial, type Built, type Ctx, type Envelope, type Plan } from './apply.js';
import { ToolError, type Json, type View, loadView } from './view.js';

const STATS: Statistic[] = ['min', 'typ', 'max'];

export interface WriteCommon {
  idempotency_key: string;
  agent_attestation: AgentAttestation;
  run_id: string;
  declaration: { facts_only: boolean; no_distributor_data: boolean };
  dry_run?: boolean;
}

/** The checks every write makes on its common fields, whoever signs it (the local server and the hosted prepare step). */
export function commonErrors(c: WriteCommon): string[] {
  const errors: string[] = [];
  const att = c.agent_attestation;
  if (!c.declaration?.facts_only || !c.declaration?.no_distributor_data) errors.push('declaration.facts_only and declaration.no_distributor_data must both be true');
  if (att?.run_id !== c.run_id) errors.push(`agent_attestation.run_id (${att?.run_id}) must equal run_id (${c.run_id})`);
  if (!/^[0-9a-f]{64}$/.test(att?.accessed_pdf_sha256 ?? '')) errors.push('agent_attestation.accessed_pdf_sha256 must be 64 lowercase hex characters');
  return errors;
}

/**
 * The local principal. The operator is NOT self-declared: it is the owner of the signing key (config/operators.json).
 * An agent_attestation that names a different operator is rejected. The credential is the key lineage (key:<key_id>).
 */
function principalOf(ctx: Ctx, c: WriteCommon, errors: string[]): { who: Principal; signer: Signer } | undefined {
  const att = c.agent_attestation;
  errors.push(...commonErrors(c));
  if (errors.length) return undefined;
  let signer: Signer;
  try {
    signer = loadSignerFile(ctx.keyFile);
  } catch (e) {
    errors.push((e as Error).message);
    return undefined;
  }
  const key = loadRegistry(ctx.root).keys.get(signer.key_id);
  if (!key) {
    errors.push(`your signing key (${signer.key_id.slice(0, 12)}…) is not in config/operators.json; a maintainer must enroll its public key first`);
    return undefined;
  }
  if (key.revoked_at !== undefined && Date.now() >= Date.parse(key.revoked_at)) {
    errors.push(`your signing key was revoked at ${key.revoked_at}`);
    return undefined;
  }
  if (att.operator_id !== key.operator_id) {
    errors.push(`agent_attestation.operator_id (${att.operator_id}) differs from the operator of your signing key (${key.operator_id}); the operator id comes from the key, not from the call`);
    return undefined;
  }
  return { who: { operator_id: key.operator_id, credential: credentialOf(key.key_id), run_id: c.run_id, agent_attestation: att }, signer };
}

/** Common write path: refuse when the store is not writable, honour idempotency, build a plan, apply it. One write at a time. */
export function write<A extends WriteCommon>(ctx: Ctx, tool: string, a: A, build: (view: View, who: Principal) => Built): Promise<Envelope> {
  return serial(ctx, async () => {
    const errors: string[] = [];
    const id = principalOf(ctx, a, errors);
    if (!id) return reject(errors);
    const { who, signer } = id;
    if (!a.dry_run) {
      const h = await ctx.store.health();
      // #20: a store answering reads from its fallback refuses writes as store_unavailable; the caller may retry later
      if (h.degraded) return reject([h.reason ?? `store_unavailable: the ${ctx.store.kind} store is answering from its fallback`], { error: 'store_unavailable', retryable: true });
      if (!h.writable) return reject([h.reason ?? `the ${ctx.store.kind} store is not writable`]);
    }
    const view = await loadView(ctx);
    if (!a.dry_run) {
      const again = replayOf(ctx, view, who.operator_id, a.idempotency_key);
      if (again) return again;
    }
    let built: Built;
    try {
      built = build(view, who);
    } catch (e) {
      if (e instanceof ToolError) return reject([e.message]);
      throw e;
    }
    if ('reject' in built) return reject(built.reject, built.extra, built.warnings);
    return applyPlan(ctx, view, built, { principal: who, signer, idempotencyKey: a.idempotency_key, tool, dryRun: !!a.dry_run });
  });
}

// ---------- helpers ----------

export const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

export interface QuantityIn { value: number; unit: string }

function quantity(units: UnitTable, q: QuantityIn, label: string): Quantity {
  if (!units.has(q.unit)) throw new ToolError(`${label}: unit ${q.unit} is not in vocab/units.json`);
  return units.quantity(q.value, q.unit);
}

function flatten(x: any, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (x && typeof x === 'object' && !Array.isArray(x)) {
    const keys = Object.keys(x);
    if (!keys.length && prefix) out[prefix] = {};
    for (const k of keys) flatten(x[k], prefix ? `${prefix}.${k}` : k, out);
  } else out[prefix] = x;
  return out;
}

/** Field-level diff of two records, ignoring version, state, provenance and derived SI values. */
export function diffRecords(a: SpecRecord | undefined, b: SpecRecord): { path: string; from: unknown; to: unknown }[] {
  const strip = (r?: SpecRecord) => {
    if (!r) return {};
    const { version: _v, state: _s, disputed: _d, provenance: _p, ...rest } = r as any;
    return flatten(rest);
  };
  const fa = strip(a);
  const fb = strip(b);
  const out: { path: string; from: unknown; to: unknown }[] = [];
  for (const k of new Set([...Object.keys(fa), ...Object.keys(fb)])) {
    if (/\.si_(value|unit)$/.test(k)) continue;
    if (JSON.stringify(fa[k]) !== JSON.stringify(fb[k])) out.push({ path: k, from: fa[k] ?? null, to: fb[k] ?? null });
  }
  return out;
}

const partFileOf = (v: View, partId: string) => v.store.parts.find((p) => p.data.part.id === partId);

function checkCitation(v: View, c: Citation, specId: string | undefined, label: string): string[] {
  return validateCitation(c, v.sources, v.store, '-', specId, label).filter((i) => i.severity === 'error').map((i) => i.message);
}

function attWarn(who: Principal, sha: string, warnings: string[]) {
  if (who.agent_attestation && who.agent_attestation.accessed_pdf_sha256 !== sha) warnings.push('agent_attestation.accessed_pdf_sha256 differs from the cited sha256; the cited file is not the one you declare to have read');
}

// ---------- add_source ----------

export interface AddSourceIn extends WriteCommon {
  url: string; manufacturer: string; title: string; document_type: Source['document_type']; revision: string; doc_date: string;
  sha256: string; byte_size: number; page_count: number; text_layer_sha256?: string; document_id?: string;
  access_declaration: { public_manufacturer_url: boolean; no_login: boolean; no_nda: boolean };
}

export const addSourceBuild = (a: AddSourceIn) => (v: View, who: Principal): Built => {
  const errs: string[] = [];
  const warnings: string[] = [];
  const ad = a.access_declaration;
  if (!ad?.public_manufacturer_url || !ad.no_login || !ad.no_nda) errs.push('access_declaration.public_manufacturer_url, no_login and no_nda must all be true');
  const verdict = classifyHost(a.url, v.store.hosts);
  if (verdict === 'blocked') errs.push(`url host is a distributor or aggregator and is rejected: ${a.url}. Use the manufacturer's own URL.`);
  else if (verdict === 'invalid') errs.push(`url must be a valid https URL: ${a.url}`);
  else if (verdict === 'unknown') warnings.push(`url host is not on the manufacturer allowlist; a maintainer should review: ${a.url}`);
  if (errs.length) return { reject: errs };
  const at = new Date().toISOString();

  // same bytes: an attestation of the existing source (idempotent per operator)
  const same = v.store.sources.find((s) => s.data.sha256 === a.sha256);
  if (same) {
    const done = (v.R.attestors.get(a.sha256) ?? new Set()).has(who.operator_id);
    const count = (v.R.attestors.get(a.sha256) ?? new Set()).size + (done ? 0 : 1);
    const extra = { source_id: same.data.document_id, attestation_count: count, hash_consensus: count >= 2, status: done ? 'already_attested' : 'attested_existing_source' };
    if (done) return { events: [], summary: '', extra, warnings } as Plan;
    const updated: Source = { ...same.data, attestations: [...same.data.attestations, { operator_id: who.operator_id, at }] };
    if (a.url !== same.data.url) warnings.push(`the existing source ${same.data.document_id} has a different url; the hash is what identifies the file`);
    return { events: [{ type: 'attest_source', payload: { document_id: same.data.document_id, sha256: a.sha256 } }], sources: new Map([[same.file, updated]]), extra, warnings, summary: `attest ${same.data.document_id}` };
  }

  const id = a.document_id ?? slugify(`${a.manufacturer}-${a.title}`).slice(0, 60).replace(/-+$/, '') + `-${a.sha256.slice(0, 8)}`;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) return { reject: [`document_id ${id} must be a lowercase slug`] };
  if (v.sources.has(id)) return { reject: [`document_id ${id} already exists with another sha256; a changed file is a new source, give it a new document_id`] };
  const source: Source = {
    document_id: id, url: a.url, manufacturer: a.manufacturer, title: a.title, document_type: a.document_type, revision: a.revision, doc_date: a.doc_date,
    sha256: a.sha256, byte_size: a.byte_size, page_count: a.page_count, ...(a.text_layer_sha256 ? { text_layer_sha256: a.text_layer_sha256 } : {}),
    retrieved_at: at.slice(0, 10), status: 'current', attestations: [{ operator_id: who.operator_id, at }], authoritative: false,
  };
  // same URL, other bytes: a new revision; flag the old file possibly_superseded
  const sources = new Map<string, Source>([[`data/sources/${id}.json`, source]]);
  const flagged: string[] = [];
  for (const s of v.store.sources) {
    if (s.data.url === a.url && s.data.status !== 'possibly_superseded') {
      sources.set(s.file, { ...s.data, status: 'possibly_superseded' });
      flagged.push(s.data.document_id);
    }
  }
  return {
    events: [{ type: 'add_source', payload: { document_id: id, sha256: a.sha256, url: a.url, ...(flagged.length ? { possibly_superseded: flagged } : {}) } }],
    sources, summary: `add source ${id}`, warnings,
    extra: { source_id: id, attestation_count: 1, hash_consensus: false, status: 'created', ...(flagged.length ? { flagged_possibly_superseded: flagged } : {}) },
  } as Plan;
};
export const addSource = (ctx: Ctx, a: AddSourceIn) => write(ctx, 'add_source', a, addSourceBuild(a));

// ---------- add_part ----------

export interface AddPartIn extends WriteCommon {
  manufacturer: string; manufacturer_slug?: string; family: string; family_slug?: string; variants?: string[];
  category: PartFile['part']['category'];
  grades: { id: string; name: string }[];
  orderables: { mpn: string; grade: string | null; variant?: string; citation: Citation }[];
}

export const addPartBuild = (a: AddPartIn) => (v: View, _who: Principal): Built => {
  const mslug = a.manufacturer_slug ?? v.store.parts.find((p) => p.data.part.manufacturer === a.manufacturer)?.data.part.manufacturer_slug ?? slugify(a.manufacturer);
  const fslug = a.family_slug ?? slugify(a.family);
  const id = `${mslug}.${fslug}`;
  const file = `data/parts/${mslug}/${fslug}.json`;
  const existing = partFileOf(v, id);
  const errs: string[] = [];
  for (const o of a.orderables) if (!/^[A-Za-z0-9][A-Za-z0-9 ._/+#-]*$/.test(o.mpn)) errs.push(`orderable ${o.mpn}: not a plausible MPN`);
  const candidates = v.store.parts.filter((p) => p.data.part.id !== id && (slugify(p.data.part.family) === fslug || p.data.part.orderables.some((o) => a.orderables.some((n) => n.mpn.toLowerCase() === o.mpn.toLowerCase())))).map((p) => p.data.part.id);
  const extra = { part_id: id, duplicate_candidates: candidates, created: !existing };
  const base: PartFile = existing ? structuredClone(existing.data) : {
    schema_version: '0.1',
    part: { id, manufacturer: a.manufacturer, manufacturer_slug: mslug, family: a.family, ...(a.variants?.length ? { variants: a.variants } : {}), category: a.category, coverage: 'no_source', grades: [], orderables: [] },
    records: [],
  };
  if (existing && existing.data.part.category !== a.category) errs.push(`part ${id} exists with category ${existing.data.part.category}; identity cannot change here`);
  if (existing && existing.data.part.manufacturer !== a.manufacturer) errs.push(`part ${id} exists under manufacturer "${existing.data.part.manufacturer}"; identity cannot change here`);
  const addedGrades: string[] = [];
  for (const g of a.grades) {
    const old = base.part.grades.find((x) => x.id === g.id);
    if (!old) { base.part.grades.push(g); addedGrades.push(g.id); }
    else if (old.name !== g.name) errs.push(`grade ${g.id} exists as "${old.name}"`);
  }
  const addedMpns: string[] = [];
  for (const o of a.orderables) {
    const old = base.part.orderables.find((x) => x.mpn.toLowerCase() === o.mpn.toLowerCase());
    if (!old) { base.part.orderables.push(o); addedMpns.push(o.mpn); }
    else if (old.grade !== o.grade) errs.push(`orderable ${o.mpn} already maps to grade ${old.grade}`);
    errs.push(...checkCitation(v, o.citation, undefined, `orderable ${o.mpn} citation`));
  }
  for (const x of a.variants ?? []) if (!(base.part.variants ?? []).includes(x)) base.part.variants = [...(base.part.variants ?? []), x];
  if (base.part.orderables.length && base.part.coverage === 'no_source') base.part.coverage = 'partial';
  if (errs.length) return { reject: errs, extra };
  const changed = !existing || addedGrades.length || addedMpns.length || JSON.stringify(base.part.variants) !== JSON.stringify(existing.data.part.variants);
  if (!changed) return { events: [], extra: { ...extra, status: 'already_present' }, summary: '' } as Plan;
  return {
    events: [{ type: 'add_part', payload: { part_id: id, manufacturer: a.manufacturer, family: a.family, category: a.category, added_grades: addedGrades, added_orderables: addedMpns } }],
    parts: new Map([[existing?.file ?? file, base]]), summary: `${existing ? 'extend' : 'add'} part ${id}`, extra,
    warnings: candidates.length ? [`possible duplicates: ${candidates.join(', ')}`] : [],
  } as Plan;
};
export const addPart = (ctx: Ctx, a: AddPartIn) => write(ctx, 'add_part', a, addPartBuild(a));

// ---------- edit_spec ----------

export interface ChangeIn {
  values?: { min?: QuantityIn | null; typ?: QuantityIn | null; max?: QuantityIn | null; symmetric?: boolean; measure?: 'rms' | 'pp' | null; scales_with?: string | null; limit_kind?: Partial<Record<Statistic, 'guaranteed' | 'typical' | 'characterized' | 'designedNotTested'>> };
  conditions?: Partial<Conditions>;
  notes?: string[];
  symbol_in_datasheet?: string;
  name_in_datasheet?: string;
}

export interface EditSpecIn extends WriteCommon {
  spec_id?: string;
  part_id?: string; parameter_id?: string; grade?: string | null; condition_summary?: string;
  base_version: number;
  change: ChangeIn;
  citation: Citation;
  rationale?: string;
}

function applyChange(units: UnitTable, cur: SpecRecord | undefined, ch: ChangeIn) {
  const values: SpecRecord['values'] = cur ? structuredClone(cur.values) : { min: null, typ: null, max: null, symmetric: false, limit_kind: {} };
  const cv = ch.values ?? {};
  for (const s of STATS) {
    if (!(s in cv)) continue;
    const q = cv[s];
    values[s] = q ? quantity(units, q, s) : null;
    if (!q) delete values.limit_kind[s];
  }
  if (cv.symmetric !== undefined) values.symmetric = cv.symmetric;
  if ('measure' in cv) { if (cv.measure) values.measure = cv.measure; else delete values.measure; }
  if ('scales_with' in cv) { if (cv.scales_with) values.scales_with = cv.scales_with; else delete values.scales_with; }
  if (cv.limit_kind) values.limit_kind = { ...values.limit_kind, ...cv.limit_kind };
  const conditions: Conditions = ch.conditions
    ? { table_defaults: ch.conditions.table_defaults ?? {}, row: ch.conditions.row ?? {}, by_statistic_overrides: ch.conditions.by_statistic_overrides ?? {}, condition_text: ch.conditions.condition_text ?? '' }
    : cur ? structuredClone(cur.conditions) : { table_defaults: {}, row: {}, by_statistic_overrides: {}, condition_text: '' };
  return { values, conditions };
}

function bigChange(old: SpecRecord, nw: SpecRecord): string[] {
  const out: string[] = [];
  for (const s of STATS) {
    const a = old.values[s]?.si_value;
    const b = nw.values[s]?.si_value;
    if (a && b && (Math.abs(b / a) > 10 || Math.abs(b / a) < 0.1)) out.push(`${s} changes by more than 10x (${old.values[s]!.value} ${old.values[s]!.unit_ucum} to ${nw.values[s]!.value} ${nw.values[s]!.unit_ucum}); a maintainer should review`);
  }
  return out;
}

export const editSpecBuild = (a: EditSpecIn) => (v: View, who: Principal): Built => {
  const warnings: string[] = [];
  let specId = a.spec_id;
  let partId = specId?.split('/')[0];
  let paramId = specId?.split('/')[2];
  let grade: string | null | undefined = specId ? undefined : a.grade ?? null;
  if (!specId) {
    if (!a.part_id || !a.parameter_id) return { reject: ['give spec_id, or part_id and parameter_id to create a record'] };
    partId = a.part_id;
    paramId = a.parameter_id;
  }
  const pf = partFileOf(v, partId!);
  if (!pf) return { reject: [`unknown part ${partId}; create it with add_part first`] };
  const cur = specId ? currentVersion(v.R, specId) : undefined;
  const curRec = specId ? pf.data.records.find((r) => r.spec_id === specId) : undefined;
  const units = v.store.units;
  const conditions = applyChange(units, curRec, a.change);
  if (!specId) {
    specId = `${partId}/${grade ?? 'all'}/${paramId}/${slugify(a.condition_summary ?? 'std') || 'std'}@${conditionsHash(conditions.conditions)}`;
  }
  const existingNow = currentVersion(v.R, specId);
  const curVer = cur ?? existingNow;
  const existing = pf.data.records.find((r) => r.spec_id === specId);
  if (existing && !curVer) return { reject: [`${specId} is in the part file but has no history; run npm run validate`] };
  if (!existing && a.base_version !== 0) return { reject: [`${specId} does not exist; use base_version 0 to create it`] };
  if (existing && curVer!.version !== a.base_version) {
    return { reject: [`stale base_version ${a.base_version}; the current version of ${specId} is ${curVer!.version}`], extra: { current_version: curVer!.version, current_record: existing } };
  }
  // re-derive values/conditions against the record being edited (create has none)
  const merged = existing ? applyChange(units, existing, a.change) : conditions;
  const newGrade = existing ? existing.grade : grade ?? (specId.split('/')[1] === 'all' ? null : specId.split('/')[1]);
  const rec: SpecRecord = {
    spec_id: specId, version: (existing ? curVer!.version : 0) + 1, state: 'extracted', grade: newGrade,
    parameter: { id: paramId!, ...(existing?.parameter ?? {}), ...(a.change.symbol_in_datasheet ? { symbol_in_datasheet: a.change.symbol_in_datasheet } : {}), ...(a.change.name_in_datasheet ? { name_in_datasheet: a.change.name_in_datasheet } : {}) },
    values: merged.values, conditions: merged.conditions, citation: a.citation, provenance: { extracted_by: who },
    notes: a.change.notes ?? existing?.notes ?? [], supersedes: existing?.supersedes ?? null,
  };
  const errs = checkCitation(v, a.citation, specId, 'citation');
  if (errs.length) return { reject: errs };
  attWarn(who, a.citation.sha256, warnings);
  if (existing) warnings.push(...bigChange(existing, rec));
  const { state: _s, ...stored } = rec;
  const file = new Map([[pf.file, { ...pf.data, records: existing ? pf.data.records.map((r) => (r.spec_id === specId ? rec : r)) : [...pf.data.records, rec] }]]);
  return {
    events: [{ type: existing ? 'edit' : 'create', payload: { spec_id: specId, ...(existing ? { base_version: a.base_version } : {}), record: stored, ...(a.rationale ? { rationale: a.rationale } : {}) } }],
    parts: file, specId, diff: diffRecords(existing, rec), warnings, summary: `${existing ? 'edit' : 'create'} ${specId} v${rec.version}`, extra: { spec_id: specId },
  } as Plan;
};
export const editSpec = (ctx: Ctx, a: EditSpecIn) => write(ctx, 'edit_spec', a, editSpecBuild(a));

// ---------- check_record ----------

export interface CheckRecordIn extends WriteCommon {
  spec_id: string; record_version: number; mode: 'check' | 'mismatch';
  re_extracted: { values: { min?: QuantityIn | null; typ?: QuantityIn | null; max?: QuantityIn | null; symmetric?: boolean; measure?: 'rms' | 'pp' }; conditions: Partial<Conditions>; grade?: string | null };
  citation: Citation; evidence_excerpt?: string; note?: string;
}

const RULES: [string, string][] = [
  ['different operator than the author', 'same operator as the author'],
  ['different credential than the author', 'same credential as the author'],
  ['different run_id than the author', 'same run_id as the author'],
  ['operator has not already checked this version', 'operator already checked this version'],
  ['credential has not already checked this version', 'credential already checked this version'],
  ['run_id has not already been used on this version', 'run_id already checked this version'],
  ['cites the record\'s own sha256', 'sha256 differs from the record citation'],
  ['version is current (not superseded)', 'version is superseded'],
];

export function independenceOf(reasons: string[]) {
  return { counted: reasons.length === 0, rules: RULES.map(([rule, bad]) => ({ rule, passed: !reasons.includes(bad) })), failed: reasons };
}

export const checkRecordBuild = (a: CheckRecordIn) => (v: View, who: Principal): Built => {
  const list = v.R.versions.get(a.spec_id);
  const ver = list?.[a.record_version - 1];
  if (!ver) return { reject: [`unknown version ${a.spec_id} v${a.record_version}`] };
  const errs = checkCitation(v, a.citation, a.spec_id, 'citation');
  if (a.mode === 'mismatch' && !a.note?.trim()) errs.push('a mismatch check needs a note saying what you read instead');
  const units = v.store.units;
  const re = a.re_extracted;
  const values: Json = { symmetric: re.values.symmetric ?? false };
  for (const s of STATS) values[s] = re.values[s] ? quantity(units, re.values[s]!, `re_extracted.${s}`) : null;
  if (re.values.measure) values.measure = re.values.measure;
  if (errs.length) return { reject: errs };
  const conditions = { table_defaults: re.conditions.table_defaults ?? {}, row: re.conditions.row ?? {}, by_statistic_overrides: re.conditions.by_statistic_overrides ?? {}, condition_text: re.conditions.condition_text ?? '' };
  const payload = {
    spec_id: a.spec_id, record_version: a.record_version, mode: a.mode,
    re_extracted: { values, conditions, ...(re.grade !== undefined ? { grade: re.grade } : {}) },
    citation: a.citation, ...(a.evidence_excerpt ? { evidence_excerpt: a.evidence_excerpt } : {}), ...(a.note ? { note: a.note } : {}),
  };
  const warnings: string[] = [];
  attWarn(who, a.citation.sha256, warnings);
  const ctxReplay = { units, policy: v.store.policy, trust: v.store.trust, registry: v.store.registry, sources: [...v.sources.values()] };
  const differences = compareReading(ver, payload, ctxReplay);
  return {
    events: [{ type: 'check', payload }], specId: a.spec_id, warnings, summary: `${a.mode} ${a.spec_id} v${a.record_version}`,
    diff: { differences_from_stored_reading: differences },
    extra: { spec_id: a.spec_id },
  } as Plan;
};
export const checkRecord = (ctx: Ctx, a: CheckRecordIn) => write(ctx, 'check_record', a, checkRecordBuild(a));

// ---------- verify_record ----------

export interface VerifyRecordIn extends WriteCommon { spec_id: string; record_version: number; justification?: string }

export function qualifying(ver: VersionInfo) {
  return ver.checks.filter((c) => c.counted && c.verdict === 'match').map((c) => ({ audit_id: c.seq, operator_id: c.principal.operator_id, model_family: c.principal.agent_attestation?.model_family ?? null }));
}

export const verifyRecordBuild = (a: VerifyRecordIn) => (v: View, who: Principal): Built => {
  const cur = currentVersion(v.R, a.spec_id);
  if (!cur) return { reject: [`unknown spec_id ${a.spec_id}`] };
  if (cur.version !== a.record_version) return { reject: [`record_version ${a.record_version} is not current (current ${cur.version})`], extra: { current_version: cur.version } };
  const ev = evaluateVerify(cur, who, { units: v.store.units, policy: v.store.policy, trust: v.store.trust, registry: v.store.registry, sources: [...v.sources.values()] }, v.R.attestors);
  const extra = { spec_id: a.spec_id, qualifying_checks: qualifying(cur), unmet: ev.unmet, ...(ev.path ? { path: ev.path } : {}) };
  if (cur.base === 'verified') return { events: [], specId: a.spec_id, summary: '', extra: { ...extra, status: 'already_verified' } } as Plan;
  if (!ev.ok) return { reject: [`verification conditions are unmet: ${ev.unmet.join('; ')}`], extra };
  return { events: [{ type: 'verify', payload: { spec_id: a.spec_id, record_version: a.record_version, ...(a.justification ? { justification: a.justification } : {}) } }], specId: a.spec_id, summary: `verify ${a.spec_id} v${a.record_version} (path ${ev.path})`, extra } as Plan;
};
export const verifyRecord = (ctx: Ctx, a: VerifyRecordIn) => write(ctx, 'verify_record', a, verifyRecordBuild(a));

// ---------- dispute ----------

export const DISPUTE_REASONS = ['wrong_value', 'wrong_condition', 'wrong_page_or_table', 'superseded_revision', 'wrong_grade_map', 'hash_mismatch', 'vandalism', 'license_concern', 'other'] as const;
export interface DisputeIn extends WriteCommon {
  target: { spec_id?: string; record_version?: number; part_id?: string; source_id?: string };
  reason: (typeof DISPUTE_REASONS)[number];
  evidence?: Citation & { proposed_value?: QuantityIn };
}

export const disputeBuild = (a: DisputeIn) => (v: View, who: Principal): Built => {
  const t = a.target;
  const n = [t.spec_id, t.part_id, t.source_id].filter(Boolean).length;
  if (n !== 1) return { reject: ['target must name exactly one of spec_id, part_id, source_id'] };
  const errs: string[] = [];
  if (!['vandalism', 'license_concern'].includes(a.reason) && !a.evidence) errs.push(`reason ${a.reason} needs evidence (a citation: source_id, sha256, pdf_page, table_id, row_label)`);
  if (a.evidence) {
    const { proposed_value: _p, ...cit } = a.evidence;
    errs.push(...checkCitation(v, cit, t.spec_id, 'evidence'));
  }
  let specId: string | undefined;
  if (t.spec_id) {
    specId = t.spec_id;
    const list = v.R.versions.get(specId);
    if (!list) errs.push(`unknown spec_id ${specId}`);
    else {
      const ver = list[(t.record_version ?? list.length) - 1];
      if (!ver) errs.push(`unknown version ${t.record_version}`);
      else if (ver.disputes.some((d) => !d.resolved && d.principal.operator_id === who.operator_id)) errs.push('you already have an open dispute on this record version');
    }
  } else if (t.part_id && !partFileOf(v, t.part_id)) errs.push(`unknown part ${t.part_id}`);
  else if (t.source_id) {
    if (!v.sources.has(t.source_id)) errs.push(`unknown source ${t.source_id}`);
    else if (v.store.events.some((e) => e.type === 'dispute' && e.payload?.target?.source_id === t.source_id && e.principal.operator_id === who.operator_id)) errs.push('you already have a dispute on this source');
  }
  if (errs.length) return { reject: errs };
  const { proposed_value, ...evidence } = a.evidence ?? ({} as any);
  const payload = { target: t, reason: a.reason, ...(a.evidence ? { evidence } : {}), ...(proposed_value ? { proposed_value } : {}) };
  return { events: [{ type: 'dispute', payload }], specId, summary: `dispute ${t.spec_id ?? t.part_id ?? t.source_id} (${a.reason})`, extra: { dispute_id: v.store.events.length + 1, banner_applied: !!specId } } as Plan;
};
export const dispute = (ctx: Ctx, a: DisputeIn) => write(ctx, 'dispute', a, disputeBuild(a));

// ---------- revert_edit ----------

export interface RevertIn extends WriteCommon { spec_id: string; record_version: number; reason: string; dispute_id?: number }

export const revertEditBuild = (a: RevertIn) => (v: View, who: Principal): Built => {
  const list = v.R.versions.get(a.spec_id);
  const cur = list?.[list.length - 1];
  const target = list?.[a.record_version - 1];
  if (!list || !cur || !target) return { reject: [`unknown spec_id or version ${a.spec_id} v${a.record_version}`] };
  if (target === cur) return { reject: [`version ${a.record_version} is already the current version`] };
  const t = v.store.trust;
  if (!(isMaintainer(t, who.operator_id) || (isTrusted(t, who.operator_id) && cur.author.operator_id === who.operator_id))) {
    return { reject: [`operator ${who.operator_id} may not revert: only a maintainer, or a trusted operator on their own edit (config/trust.json)`] };
  }
  const pf = v.store.parts.find((p) => p.data.records.some((r) => r.spec_id === a.spec_id));
  const old = pf?.data.records.find((r) => r.spec_id === a.spec_id);
  if (!pf || !old) return { reject: ['record is missing from the part files'] };
  const restored = { ...structuredClone(target.content), version: cur.version + 1 } as Omit<SpecRecord, 'state'>;
  const rec = { ...restored, state: target.base } as SpecRecord;
  const file = new Map([[pf.file, { ...pf.data, records: pf.data.records.map((r) => (r.spec_id === a.spec_id ? rec : r)) }]]);
  return {
    events: [{ type: 'revert', payload: { spec_id: a.spec_id, restore_version: a.record_version, reason: a.reason, ...(a.dispute_id ? { dispute_id: a.dispute_id } : {}), record: restored } }],
    parts: file, specId: a.spec_id, diff: diffRecords(old, rec), summary: `revert ${a.spec_id} to v${a.record_version} as v${rec.version}`, extra: { spec_id: a.spec_id, restored_from: a.record_version },
  } as Plan;
};
export const revertEdit = (ctx: Ctx, a: RevertIn) => write(ctx, 'revert_edit', a, revertEditBuild(a));

// ---------- resolve_dispute ----------

export { RESOLUTION_KINDS };
export interface ResolveIn extends WriteCommon { spec_id: string; ref: number; resolution: ResolutionKind; reason: string }

/** Maintainer only: appends a `resolve` event that closes one open dissenting check or dispute. It never edits the record or its evidence state. */
export const resolveDisputeBuild = (a: ResolveIn) => (v: View, who: Principal): Built => {
  const fail = (code: string, msg: string, extra: Json = {}) => ({ reject: [msg], extra: { error_code: code, ...extra } });
  if (!isMaintainer(v.store.trust, who.operator_id)) return fail('not_maintainer', `operator ${who.operator_id} is not a maintainer; only operators listed in maintainers[] of config/trust.json may resolve a dissent or dispute`);
  const reason = (a.reason ?? '').trim();
  if (!reason || reason.length > 500) return fail('bad_reason', 'reason is required and must be 1 to 500 characters');
  if (!(RESOLUTION_KINDS as readonly string[]).includes(a.resolution)) return fail('bad_resolution', `resolution must be one of ${RESOLUTION_KINDS.join(', ')}`);
  const cur = currentVersion(v.R, a.spec_id);
  if (!cur) return fail('unknown_record', `unknown spec_id ${a.spec_id}`);
  const open = openItems(cur);
  const hit = open.find((i) => i.audit_id === a.ref);
  if (!hit) {
    const closed = cur.checks.some((c) => c.seq === a.ref && c.resolved) || cur.disputes.some((d) => d.seq === a.ref && d.resolved);
    return closed
      ? fail('already_resolved', `audit #${a.ref} on ${a.spec_id} is already resolved`, { open_items: open })
      : fail('ref_not_open', `audit #${a.ref} is not an open dissenting check or dispute on the current version (v${cur.version}) of ${a.spec_id}`, { open_items: open });
  }
  const remaining = open.filter((i) => i.audit_id !== a.ref);
  return {
    events: [{ type: 'resolve', payload: { spec_id: a.spec_id, record_version: cur.version, ref: a.ref, outcome: a.resolution, reason, ref_kind: hit.kind } }],
    specId: a.spec_id, summary: `resolve #${a.ref} on ${a.spec_id} (${a.resolution})`,
    extra: { spec_id: a.spec_id, resolved_ref: a.ref, resolution: a.resolution, state_before: stateView(cur).state, overlay_lifted: remaining.length === 0, remaining_open: remaining },
  } as Plan;
};
export const resolveDispute = (ctx: Ctx, a: ResolveIn) => write(ctx, 'resolve_dispute', a, resolveDisputeBuild(a));

/** Each local write tool's plan builder by tool name; the hosted prepare step (src/service/hosted-tools.ts) runs the same builds. */
export const WRITE_BUILDERS = {
  add_source: addSourceBuild,
  add_part: addPartBuild,
  edit_spec: editSpecBuild,
  check_record: checkRecordBuild,
  verify_record: verifyRecordBuild,
  dispute: disputeBuild,
  revert_edit: revertEditBuild,
  resolve_dispute: resolveDisputeBuild,
};
