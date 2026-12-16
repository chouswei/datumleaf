import {
  STATE_ORDER, confidenceOf, currentVersion, loadConfig, relClose, replay, stateView,
  type ParamDef, type PartFile, type ReplayResult, type Source, type SpecRecord, type State, type Store, type StorePort, type UnitTable,
} from '../core/index.js';

/** A loaded store plus its replayed history. Built fresh for every tool call so the server never serves stale data. */
export interface View {
  store: Store;
  R: ReplayResult;
  sources: Map<string, Source>;
  /** set when the snapshot this view was built from came from a store's fallback (#20); as_of is that data's last seq */
  degraded?: { as_of: number };
}

export type Json = Record<string, any>;

export function viewOf(store: Store): View {
  const sources = new Map(store.sources.map((s) => [s.data.document_id, s.data]));
  const R = replay(store.events, { units: store.units, policy: store.policy, trust: store.trust, registry: store.registry, sources: [...sources.values()] });
  return { store, R, sources };
}

/**
 * Config from the data root, data from the store (one snapshot, so a call never sees half a write). The snapshot's own
 * degraded mark goes on the view, so answers built from it are marked by the source that answered.
 */
export async function loadView(ctx: { root: string; store: StorePort }): Promise<View> {
  const config = loadConfig(ctx.root);
  const { degraded, ...data } = await ctx.store.snapshot();
  const view = viewOf({ root: ctx.root, ...config, ...data });
  return degraded ? { ...view, degraded } : view;
}

export class ToolError extends Error {}

const norm = (s: string) => s.trim().toLowerCase();

/** Resolve a part query: exact tier (part id, family, variant, MPN) first, then a prefix tier (MPN beginning with the query or the query beginning with a family). */
export function matchParts(view: View, query: string, manufacturer?: string): PartFile[] {
  const q = norm(query);
  const m = manufacturer ? norm(manufacturer) : undefined;
  const all = view.store.parts.map((p) => p.data).filter((p) => !m || norm(p.part.manufacturer) === m || p.part.manufacturer_slug === m);
  const exact = all.filter(
    ({ part }) => norm(part.id) === q || norm(part.family) === q || (part.variants ?? []).some((v) => norm(v) === q) || part.orderables.some((o) => norm(o.mpn) === q),
  );
  if (exact.length) return exact;
  return all.filter(({ part }) => part.orderables.some((o) => norm(o.mpn).startsWith(q)) || (norm(part.family).length >= 3 && q.startsWith(norm(part.family))));
}

export function resolveParam(params: Map<string, ParamDef>, token: string): ParamDef | undefined {
  const t = norm(token);
  const direct = params.get(t);
  if (direct) return direct;
  for (const p of params.values()) if (norm(p.name) === t || p.aliases.some((a) => norm(a) === t)) return p;
  return undefined;
}

export function meetsState(state: State, min: State): boolean {
  return STATE_ORDER[state] >= STATE_ORDER[min];
}

/** One record as readers see it: replayed state and overlay, confidence, and its source. Never contains distributor data. */
export function recordView(view: View, file: PartFile, rec: SpecRecord): Json {
  const cur = currentVersion(view.R, rec.spec_id);
  const sv = cur ? stateView(cur) : { state: rec.state, disputed: !!rec.disputed };
  const src = view.sources.get(rec.citation.source_id);
  return {
    spec_id: rec.spec_id,
    part_id: file.part.id,
    grade: rec.grade,
    parameter: rec.parameter,
    version: rec.version,
    state: sv.state,
    disputed: sv.disputed,
    confidence: cur ? confidenceOf(cur, view.R, [...view.sources.values()]) : null,
    values: rec.values,
    conditions: rec.conditions,
    citation: rec.citation,
    source: src ? { document_id: src.document_id, title: src.title, revision: src.revision, doc_date: src.doc_date, url: src.url, status: src.status ?? 'current' } : null,
    notes: rec.notes,
    supersedes: rec.supersedes,
  };
}

/** Records of a part that pass the min_state filter (the disputed overlay never filters; it is reported). */
export function partRecords(view: View, file: PartFile, min: State): { rec: SpecRecord; out: Json }[] {
  return file.records
    .map((rec) => ({ rec, out: recordView(view, file, rec) }))
    .filter(({ out }) => meetsState(out.state, min));
}

export type CondMatch = 'match' | 'unspecified' | 'mismatch';

/** Does the record's stated condition `name` cover the asked-for value? A record that does not state it is `unspecified`, not silently matched. */
export function conditionMatch(units: UnitTable, rec: SpecRecord, name: string, q: { value: number; unit: string }): CondMatch {
  const asked = units.toSI(q.value, q.unit);
  if (!asked) throw new ToolError(`unknown unit ${q.unit} in at_conditions.${name}`);
  const c: any = rec.conditions.row[name] ?? rec.conditions.table_defaults[name];
  if (!c) return 'unspecified';
  const si = (x: any) => (x && typeof x.value === 'number' && typeof x.unit_ucum === 'string' ? units.toSI(x.value, x.unit_ucum) : undefined);
  const exact = si(c);
  if (exact) return relClose(exact.si_value, asked.si_value, 1e-9) ? 'match' : 'mismatch';
  const lo = si(c.min);
  const hi = si(c.max);
  if (!lo && !hi) return 'unspecified';
  return (!lo || asked.si_value >= lo.si_value) && (!hi || asked.si_value <= hi.si_value) ? 'match' : 'mismatch';
}

export interface Related {
  note: string;
  pcbparts: { tool: 'jlc_get_part' | 'part_lifecycle' | 'board_search'; arguments: Json; why: string }[];
}

/** Names the pcbparts calls to make next. Datumleaf never calls them and never returns what they return. */
export function related(file?: PartFile, query?: string, lcsc?: string): Related {
  const mpn = file?.part.orderables[0]?.mpn ?? query;
  const mfr = file?.part.manufacturer;
  const jlc: Json = lcsc ? { lcsc_code: lcsc } : { mpn, ...(mfr ? { manufacturer: mfr } : {}) };
  return {
    note: 'Datumleaf does not call pcbparts and holds no distributor data. Make these calls yourself; the arguments are suggestions.',
    pcbparts: [
      { tool: 'jlc_get_part', arguments: jlc, why: 'stock, price and package of the orderable part' },
      { tool: 'part_lifecycle', arguments: jlc, why: 'lifecycle status (active, NRND, last-time-buy)' },
      { tool: 'board_search', arguments: { query: file?.part.family ?? query }, why: 'boards that already use this part' },
    ],
  };
}

export const NOT_COVERED = 'not covered';
