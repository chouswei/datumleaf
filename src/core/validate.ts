import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalJson, sha256Hex } from './canonical.js';
import { classifyHost } from './hosts.js';
import { verifyChain } from './history.js';
import { RESOLUTION_KINDS, currentVersion, replay, versionDisputed, versionState } from './promotion.js';
import { PACKAGE_ROOT, SCHEMA_DIR, schemaErrors } from './schemas.js';
import { loadStore, type Store } from './store.js';
import { DOMAIN_ENUM, parseSysmlEnums } from './sysml.js';
import { relClose } from './units.js';
import type { Citation, Issue, PartFile, Quantity, SpecRecord, Source } from './types.js';

export interface ValidateOptions {
  /** extra manufacturer hosts, for tests only (for example example.com) */
  extraAllowedHosts?: string[];
  sysmlPath?: string;
  /** skip the SysML <-> vocabulary check (tests with synthetic stores) */
  skipSysml?: boolean;
  /** override PENDING_DESK_LITERALS, for tests only */
  pendingDeskLiterals?: Record<string, string[]>;
}

/** the SysML model is the export backup of the SysMLEdge desk `datumleaf`; PRs never edit it */
export const SYSML_REL = 'sysml-models/models/datumleaf.sysml';

/**
 * Vocabulary entries whose SysML literal is not yet on the desk (docs/sysml-delta-data-v02-vocab.md).
 * Tolerated with a warning, like ResolutionKind below, until staged on the desk and re-exported.
 * Remove an entry once the export contains the literal; the validator warns when an entry is
 * already in the export or names no vocabulary entry for that enum.
 */
export const PENDING_DESK_LITERALS: Record<string, string[]> = {
  PowerMonitorParameter: ['cmrr_current', 'shunt_offset_current'],
};

const AUDIT = 'data/history/audit.jsonl';
const SPEC_HASH_LEN = 6;

/** short hash of the canonical conditions (table defaults, row, per-statistic overrides) */
export function conditionsHash(c: SpecRecord['conditions']): string {
  return sha256Hex(canonicalJson({ t: c.table_defaults, r: c.row, s: c.by_statistic_overrides })).slice(0, SPEC_HASH_LEN);
}

/** heuristic: long or multi-sentence text looks like copied prose rather than a fact */
export function looksLikeProse(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const sentences = (text.match(/[.!?](\s|$)/g) ?? []).length;
  return words >= 30 || sentences >= 3;
}

export function validateCitation(c: Citation, sources: Map<string, Source>, store: Pick<Store, 'policy'>, file: string, specId: string | undefined, label: string): Issue[] {
  const out: Issue[] = [];
  const e = (message: string) => out.push({ severity: 'error', file, spec_id: specId, message: `${label}: ${message}` });
  const src = sources.get(c.source_id);
  if (!src) {
    e(`source_id ${c.source_id} has no data/sources file`);
    return out;
  }
  if (!/^[0-9a-f]{64}$/.test(c.sha256)) e('sha256 is not 64 lowercase hex characters');
  else if (c.sha256 !== src.sha256) e(`sha256 does not equal the registered sha256 of ${c.source_id}`);
  if (!Number.isInteger(c.pdf_page) || c.pdf_page < 1 || c.pdf_page > src.page_count) e(`pdf_page ${c.pdf_page} outside 1..${src.page_count}`);
  if (!c.table_id?.trim()) e('table_id is empty');
  if (!c.row_label?.trim()) e('row_label is empty');
  if ((c.row_label?.length ?? 0) > store.policy.limits.row_label_max) e(`row_label longer than ${store.policy.limits.row_label_max} characters`);
  if ((c.quote?.length ?? 0) > store.policy.limits.quote_max) e(`quote longer than ${store.policy.limits.quote_max} characters`);
  if (c.row_label && looksLikeProse(c.row_label)) out.push({ severity: 'warning', file, spec_id: specId, message: `${label}: row_label looks like copied prose` });
  return out;
}

function checkQuantity(q: Quantity | null, stat: string, param: { dimension: string; allowed_units: string[] } , store: Store, file: string, specId: string, out: Issue[]): void {
  if (!q) return;
  const e = (message: string) => out.push({ severity: 'error', file, spec_id: specId, message });
  const u = store.units.get(q.unit_ucum);
  if (!u) {
    e(`${stat}: unit ${q.unit_ucum} is not in vocab/units.json`);
    return;
  }
  if (u.dimension !== param.dimension) e(`${stat}: unit ${q.unit_ucum} has dimension ${u.dimension}, parameter needs ${param.dimension}`);
  if (!param.allowed_units.includes(q.unit_ucum)) e(`${stat}: unit ${q.unit_ucum} is not allowed for this parameter`);
  const si = store.units.toSI(q.value, q.unit_ucum)!;
  if (q.si_unit !== si.si_unit) e(`${stat}: si_unit ${q.si_unit} should be ${si.si_unit}`);
  if (!relClose(q.si_value, si.si_value, store.policy.limits.si_relative_tolerance)) e(`${stat}: si_value ${q.si_value} differs from value*factor = ${si.si_value}`);
}

export function validateRecord(rec: SpecRecord, part: PartFile['part'], sources: Map<string, Source>, store: Store, file: string): Issue[] {
  const out: Issue[] = [];
  const specId = rec.spec_id;
  const err = (message: string) => out.push({ severity: 'error', file, spec_id: specId, message });
  const warn = (message: string) => out.push({ severity: 'warning', file, spec_id: specId, message });
  for (const m of schemaErrors('record', rec)) err(`schema: ${m}`);
  if (!rec.parameter || !rec.values || !rec.citation || !rec.conditions) return out;

  const seg = specId.split('/');
  if (!specId.startsWith(part.id + '/')) err(`spec_id must start with ${part.id}/`);
  if (seg[2] !== rec.parameter.id) err(`spec_id parameter segment ${seg[2]} differs from parameter.id ${rec.parameter.id}`);
  if (seg[1] !== (rec.grade ?? 'all')) err(`spec_id grade segment ${seg[1]} differs from grade ${rec.grade ?? 'all'}`);
  const hash = specId.split('@')[1];
  if (hash && hash !== conditionsHash(rec.conditions)) warn(`spec_id hash @${hash} differs from the current conditions hash @${conditionsHash(rec.conditions)}`);

  const param = store.params.get(rec.parameter.id);
  if (!param) {
    err(`parameter ${rec.parameter.id} is not in vocab/parameters.json`);
  } else {
    const catDomain = { vref: 'vref', adc: 'adc', power_monitor: 'pm' }[part.category];
    if (param.domain !== 'common' && param.domain !== catDomain) err(`parameter domain ${param.domain} does not fit part category ${part.category}`);
    const v = rec.values;
    for (const s of ['min', 'typ', 'max'] as const) {
      checkQuantity(v[s], s, param, store, file, specId, out);
      if (v[s] && !param.statistics.includes(s)) err(`statistic ${s} is not allowed for ${param.id}`);
      if (v[s] && !v.limit_kind?.[s]) warn(`limit_kind missing for ${s}`);
    }
    for (const k of Object.keys(v.limit_kind ?? {})) if (!v[k as 'min']) err(`limit_kind given for absent statistic ${k}`);
    if (!v.min && !v.typ && !v.max) err('no min, typ or max value');
    // ordering on SI values; symmetric records hold magnitudes
    const si = (s: 'min' | 'typ' | 'max') => (v[s] ? store.units.toSI(v[s]!.value, v[s]!.unit_ucum)?.si_value : undefined);
    const present = (['min', 'typ', 'max'] as const).map((s) => [s, si(s)] as const).filter(([, x]) => x !== undefined) as [string, number][];
    for (let i = 1; i < present.length; i++) {
      if (present[i - 1][1] > present[i][1]) err(`${present[i - 1][0]} (${present[i - 1][1]}) is greater than ${present[i][0]} (${present[i][1]})`);
    }
    if (v.symmetric) {
      if (!param.symmetric_allowed) err(`symmetric is not allowed for ${param.id}`);
      for (const [s, x] of present) if (x < 0) err(`symmetric ${s} must be a magnitude (>= 0)`);
    }
    if (param.scales_with) {
      if (v.scales_with !== param.scales_with) err(`ratiometric parameter needs values.scales_with = "${param.scales_with}"`);
    } else if (v.scales_with !== undefined) err('values.scales_with is only for ratiometric parameters');
    if (param.measures?.length) {
      if (!v.measure || !param.measures.includes(v.measure)) err(`values.measure must be one of ${param.measures.join(', ')}`);
    } else if (v.measure !== undefined) err('values.measure is not used by this parameter');
  }

  out.push(...validateCitation(rec.citation, sources, store, file, specId, 'citation'));
  if (rec.citation.quote && looksLikeProse(rec.citation.quote) && rec.citation.quote.length > 200) warn('quote looks like prose');
  for (const n of rec.notes ?? []) if (looksLikeProse(n) || n.length > 200) warn('note looks like copied prose; keep notes short and in your own words');
  if (rec.grade && !part.grades.some((g) => g.id === rec.grade)) err(`grade ${rec.grade} is not listed in the part's grades`);
  if (rec.grade && !part.orderables.some((o) => o.grade === rec.grade)) err(`no orderable MPN maps to grade ${rec.grade}`);
  if (rec.supersedes && !/^[a-z0-9-]+\.[a-z0-9-]+\//.test(rec.supersedes)) warn('supersedes should be a spec_id');
  return out;
}

export function validateStore(store: Store, opts: ValidateOptions = {}): Issue[] {
  const out: Issue[] = [];
  for (const l of store.loadErrors) out.push({ severity: 'error', file: l.file, message: l.message });

  // vocabulary and units
  out.push(...validateVocab(store, opts));

  // sources
  const sources = new Map<string, Source>();
  const shas = new Map<string, string>();
  for (const { file, data: s } of store.sources) {
    for (const m of schemaErrors('source', s)) out.push({ severity: 'error', file, message: `schema: ${m}` });
    if (!s || typeof s !== 'object') continue;
    if (path.basename(file, '.json') !== s.document_id) out.push({ severity: 'error', file, message: `file name must equal document_id ${s.document_id}` });
    if (sources.has(s.document_id)) out.push({ severity: 'error', file, message: `duplicate document_id ${s.document_id}` });
    sources.set(s.document_id, s);
    if (shas.has(s.sha256)) out.push({ severity: 'error', file, message: `sha256 already registered as ${shas.get(s.sha256)}; attest the existing source instead` });
    shas.set(s.sha256, s.document_id);
    const verdict = classifyHost(s.url ?? '', store.hosts, opts.extraAllowedHosts);
    if (verdict === 'blocked') out.push({ severity: 'error', file, message: `url host is a distributor or aggregator: ${s.url}` });
    else if (verdict === 'invalid') out.push({ severity: 'error', file, message: `url must be a valid https URL: ${s.url}` });
    else if (verdict === 'unknown') out.push({ severity: 'warning', file, message: `url host is not on the manufacturer allowlist: ${s.url}` });
  }

  // history: schema, chain, replay
  store.events.forEach((e) => {
    for (const m of schemaErrors('event', e)) out.push({ severity: 'error', file: AUDIT, message: `event #${e?.seq}: schema: ${m}` });
  });
  for (const m of verifyChain(store.events)) out.push({ severity: 'error', file: AUDIT, message: m });
  for (const m of store.registry.errors) out.push({ severity: 'error', file: 'config/operators.json', message: m });
  for (const m of schemaErrors('operators', store.operators)) out.push({ severity: 'error', file: 'config/operators.json', message: `schema: ${m}` });
  const R = replay(store.events, { units: store.units, policy: store.policy, trust: store.trust, registry: store.registry, sources: [...sources.values()] });
  for (const m of R.errors) out.push({ severity: 'error', file: AUDIT, message: m });
  for (const m of R.warnings) out.push({ severity: 'warning', file: AUDIT, message: m });
  for (const s of sources.values()) {
    const att = new Set((s.attestations ?? []).map((a) => a.operator_id));
    const ev = R.attestors.get(s.sha256) ?? new Set<string>();
    if (att.size !== ev.size || [...att].some((o) => !ev.has(o))) out.push({ severity: 'warning', file: `data/sources/${s.document_id}.json`, message: 'attestations differ from the audit log (log wins)' });
  }

  // parts and records
  const seen = new Map<string, string>();
  const partIds = new Set<string>();
  for (const { file, data } of store.parts) {
    for (const m of schemaErrors('part', data)) out.push({ severity: 'error', file, message: `schema: ${m}` });
    if (!data?.part || !Array.isArray(data.records)) continue;
    const { part } = data;
    const expected = `data/parts/${part.manufacturer_slug}/${part.id.split('.').slice(1).join('.')}.json`;
    if (file !== expected) out.push({ severity: 'error', file, message: `part file must live at ${expected}` });
    if (part.id !== `${part.manufacturer_slug}.${part.id.split('.').slice(1).join('.')}`) out.push({ severity: 'error', file, message: 'part.id must start with manufacturer_slug' });
    if (partIds.has(part.id)) out.push({ severity: 'error', file, message: `duplicate part id ${part.id}` });
    partIds.add(part.id);
    if (part.coverage === 'no_source' && (data.records.length || part.orderables.length)) out.push({ severity: 'error', file, message: 'coverage "no_source" parts may have no records or orderables; cite a source first' });
    for (const o of part.orderables ?? []) {
      out.push(...validateCitation(o.citation, sources, store, file, undefined, `orderable ${o.mpn}`));
      if (o.grade && !part.grades.some((g) => g.id === o.grade)) out.push({ severity: 'error', file, message: `orderable ${o.mpn}: grade ${o.grade} is not listed in grades` });
    }
    for (const rec of data.records) {
      if (seen.has(rec.spec_id)) out.push({ severity: 'error', file, spec_id: rec.spec_id, message: `duplicate spec_id (also in ${seen.get(rec.spec_id)})` });
      seen.set(rec.spec_id, file);
      out.push(...validateRecord(rec, part, sources, store, file));
      // stored state must equal the replayed state
      const cur = currentVersion(R, rec.spec_id);
      if (!cur) {
        out.push({ severity: 'error', file, spec_id: rec.spec_id, message: 'record has no create event in data/history/audit.jsonl' });
        continue;
      }
      if (rec.version !== cur.version) out.push({ severity: 'error', file, spec_id: rec.spec_id, message: `stored version ${rec.version} differs from replayed version ${cur.version}` });
      const st = versionState(cur);
      if (rec.state !== st) out.push({ severity: 'error', file, spec_id: rec.spec_id, message: `stored state "${rec.state}" differs from replayed state "${st}"` });
      const dis = versionDisputed(cur);
      if ((rec.disputed ?? false) !== dis) out.push({ severity: 'error', file, spec_id: rec.spec_id, message: `stored disputed overlay ${rec.disputed ?? false} differs from replayed overlay ${dis}` });
      const { state: _s, disputed: _d, ...content } = rec as any;
      if (canonicalJson(content) !== canonicalJson(cur.content)) out.push({ severity: 'error', file, spec_id: rec.spec_id, message: `record content differs from history version ${cur.version}` });
    }
  }
  for (const id of R.versions.keys()) if (!seen.has(id)) out.push({ severity: 'error', file: AUDIT, spec_id: id, message: 'record exists in history but in no part file (nothing is ever deleted)' });
  return out;
}

export function validateVocab(store: Store, opts: ValidateOptions = {}): Issue[] {
  const out: Issue[] = [];
  const f = 'vocab/parameters.json';
  const e = (message: string) => out.push({ severity: 'error', file: f, message });
  for (const p of store.params.values()) {
    if (p.id !== `${p.domain}.${p.name}`) e(`${p.id}: id must be domain.name`);
    if (!p.allowed_units.includes(p.preferred_unit)) e(`${p.id}: preferred_unit ${p.preferred_unit} not in allowed_units`);
    for (const u of p.allowed_units) {
      const d = store.units.get(u);
      if (!d) e(`${p.id}: unit ${u} not in vocab/units.json`);
      else if (d.dimension !== p.dimension) e(`${p.id}: unit ${u} has dimension ${d.dimension}, parameter says ${p.dimension}`);
    }
    if (p.scales_with && p.dimension !== 'dimensionless') e(`${p.id}: ratiometric parameters must be dimensionless`);
  }
  if (opts.skipSysml) return out;
  const sysmlPath = opts.sysmlPath ?? path.join(PACKAGE_ROOT, SYSML_REL);
  if (!existsSync(sysmlPath)) {
    out.push({ severity: 'error', file: SYSML_REL, message: 'SysML model is missing' });
    return out;
  }
  const enums = parseSysmlEnums(readFileSync(sysmlPath, 'utf8'));
  const sf = SYSML_REL;
  const pending = opts.pendingDeskLiterals ?? PENDING_DESK_LITERALS;
  out.push(...stalePendingLiterals(store, enums, pending));
  for (const [domain, enumName] of Object.entries(DOMAIN_ENUM)) {
    const lits = enums.get(enumName);
    const names = [...store.params.values()].filter((p) => p.domain === domain).map((p) => p.name);
    if (!lits) {
      out.push({ severity: 'error', file: sf, message: `enum def ${enumName} is missing` });
      continue;
    }
    for (const n of names) {
      if (lits.includes(n)) continue;
      if (pending[enumName]?.includes(n)) {
        out.push({ severity: 'warning', file: sf, message: `${enumName} lacks literal ${n} (vocab has ${domain}.${n}): pending desk delta; stage it on the SysMLEdge desk and re-export (docs/sysml-delta-data-v02-vocab.md)` });
        continue;
      }
      out.push({ severity: 'error', file: sf, message: `${enumName} lacks literal ${n} (vocab has ${domain}.${n})` });
    }
    for (const l of lits) if (!names.includes(l)) out.push({ severity: 'error', file: sf, message: `${enumName} literal ${l} has no vocab entry ${domain}.${l}` });
  }
  const common = JSON.parse(readFileSync(path.join(SCHEMA_DIR, 'common.schema.json'), 'utf8')).$defs;
  const pairs: [string, string[]][] = [
    ['VerificationState', common.state.enum],
    ['LimitKind', common.limitKind.enum],
    ['Statistic', common.statistic.enum],
    ['ResolutionKind', [...RESOLUTION_KINDS]],
  ];
  for (const [en, expect] of pairs) {
    const lits = enums.get(en) ?? [];
    // ResolutionKind reaches the SysML model through the desk (docs/sysml-delta-resolve-dispute.md); until then its absence is tolerated.
    if (en === 'ResolutionKind' && !enums.has(en)) continue;
    if (lits.join(',') !== expect.join(',')) out.push({ severity: 'error', file: sf, message: `enum def ${en} (${lits.join(',')}) differs from the schema/code vocabulary (${expect.join(',')})` });
  }
  return out;
}

/**
 * Warn about PENDING_DESK_LITERALS entries that no longer do anything: the literal is already in the
 * exported model (the entry can be removed), or the entry names no vocabulary entry for that enum (it is wrong).
 */
export function stalePendingLiterals(store: Store, enums: Map<string, string[]>, pending: Record<string, string[]>): Issue[] {
  const out: Issue[] = [];
  const w = (message: string) => out.push({ severity: 'warning', file: SYSML_REL, message });
  const domainOf = new Map(Object.entries(DOMAIN_ENUM).map(([d, e]) => [e, d]));
  for (const [enumName, lits] of Object.entries(pending)) {
    const domain = domainOf.get(enumName);
    if (!domain) {
      w(`PENDING_DESK_LITERALS entry ${enumName} is not a vocabulary enum (${Object.values(DOMAIN_ENUM).join(', ')}); fix or remove it in src/core/validate.ts`);
      continue;
    }
    const names = new Set([...store.params.values()].filter((p) => p.domain === domain).map((p) => p.name));
    const inModel = new Set(enums.get(enumName) ?? []);
    for (const l of lits) {
      if (!names.has(l)) w(`PENDING_DESK_LITERALS entry ${enumName}.${l} names no vocab entry ${domain}.${l}; fix or remove it in src/core/validate.ts`);
      else if (inModel.has(l)) w(`PENDING_DESK_LITERALS entry ${enumName}.${l} is stale: the SysML model now has the literal; remove it from src/core/validate.ts`);
    }
  }
  return out;
}

const BAD_EXT = /\.(pdf|png|jpe?g|gif|bmp|tiff?|webp|ico|zip|gz|tgz|bz2|xz|7z|rar|tar|exe|dll|so|dylib|bin|doc|docx|xls|xlsx|ppt|pptx|mp3|mp4|mov|avi)$/i;

/** Reject PDFs and other binary files that are tracked by git. */
export function trackedFileIssues(root: string, files?: string[]): Issue[] {
  let list = files;
  if (!list) {
    try {
      list = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
    } catch {
      return [{ severity: 'warning', file: '.', message: 'not a git checkout; tracked-file check skipped' }];
    }
  }
  return list
    .filter((f) => BAD_EXT.test(f))
    .map((f) => ({ severity: 'error' as const, file: f, message: 'binary or document file is tracked; datasheets and images never enter git' }));
}

export function validateRepo(root: string, opts: ValidateOptions = {}): Issue[] {
  return [...validateStore(loadStore(root), opts), ...trackedFileIssues(root)];
}

export function formatIssue(i: Issue): string {
  return `${i.severity.toUpperCase()} ${i.file}${i.spec_id ? ` [${i.spec_id}]` : ''}: ${i.message}`;
}
