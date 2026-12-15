import { canonicalJson } from './canonical.js';
import { verifyIdentity, type OperatorRegistry } from './identity.js';
import { relClose, type UnitTable } from './units.js';
import type { HistoryEvent, Policy, Principal, Source, State, Trust } from './types.js';

/** Replays the audit log and recomputes every record version's state (SCOPE 10.2.1, 10.2.2). */

export interface ReplayContext {
  units: UnitTable;
  policy: Policy;
  trust: Trust;
  /** operator keys; every event's signature is verified against it */
  registry: OperatorRegistry;
  sources: Pick<Source, 'sha256' | 'authoritative'>[];
}

export interface CheckInfo {
  seq: number;
  principal: Principal;
  verdict: 'match' | 'mismatch';
  /** independent of the author and of every earlier check, and cites the right sha256 */
  counted: boolean;
  /** the check event is a legacy unsigned one: never counted as independent */
  legacy?: boolean;
  reasons: string[];
  resolved: boolean;
}

export interface DisputeInfo {
  seq: number;
  principal: Principal;
  resolved: boolean;
}

export interface VersionInfo {
  spec_id: string;
  version: number;
  /** the record as written by the creating/editing event, without `state` */
  content: any;
  author: Principal;
  created_seq: number;
  /** evidence state; the disputed overlay is derived from open checks/disputes, never stored here */
  base: 'extracted' | 'checked' | 'verified';
  superseded: boolean;
  checks: CheckInfo[];
  disputes: DisputeInfo[];
  verified_by?: Principal;
}

export interface ReplayResult {
  versions: Map<string, VersionInfo[]>;
  attestors: Map<string, Set<string>>;
  errors: string[];
  warnings: string[];
}

export function openDissent(v: VersionInfo): boolean {
  return v.checks.some((c) => c.counted && c.verdict === 'mismatch' && !c.resolved);
}
export function openDispute(v: VersionInfo): boolean {
  return v.disputes.some((d) => !d.resolved);
}
/** Every open item behind the disputed overlay: counted dissenting checks and disputes that no maintainer `resolve` has closed. */
export function openItems(v: VersionInfo): { audit_id: number; kind: 'dissenting_check' | 'dispute'; operator_id: string }[] {
  return [
    ...v.checks.filter((c) => c.counted && c.verdict === 'mismatch' && !c.resolved).map((c) => ({ audit_id: c.seq, kind: 'dissenting_check' as const, operator_id: c.principal.operator_id })),
    ...v.disputes.filter((d) => !d.resolved).map((d) => ({ audit_id: d.seq, kind: 'dispute' as const, operator_id: d.principal.operator_id })),
  ].sort((a, b) => a.audit_id - b.audit_id);
}
/** Resolution kinds a maintainer states when closing a dissent or dispute (`resolve` payload `outcome`). */
export const RESOLUTION_KINDS = ['dissent_withdrawn', 'dispute_rejected', 'dispute_upheld_value_corrected', 'other'] as const;
export type ResolutionKind = (typeof RESOLUTION_KINDS)[number];
/** Evidence state of a version: extracted, checked or verified. The disputed overlay never changes it. */
export function versionState(v: VersionInfo): State {
  return v.base;
}
/** Disputed overlay (SCOPE 8.1: disputes are an overlay, not a state): true while a dissenting check or a dispute is open. */
export function versionDisputed(v: VersionInfo): boolean {
  return openDissent(v) || openDispute(v);
}
export function currentVersion(r: ReplayResult, specId: string): VersionInfo | undefined {
  const l = r.versions.get(specId);
  return l?.[l.length - 1];
}

export const isMaintainer = (t: Trust, op: string) => t.maintainers.includes(op);
export const isTrusted = (t: Trust, op: string) => t.maintainers.includes(op) || t.trusted_operators.includes(op);
const family = (p: Principal) => p.agent_attestation?.model_family?.trim().toLowerCase() || '';

function round12(n: number): number {
  return n === 0 ? 0 : Number(n.toPrecision(12));
}

/** Convert quantities to SI and round numbers so equal readings in different units compare equal. */
function normalise(x: any, units: UnitTable): any {
  if (Array.isArray(x)) return x.map((i) => normalise(i, units));
  if (x && typeof x === 'object') {
    if (typeof x.value === 'number' && typeof x.unit_ucum === 'string' && units.has(x.unit_ucum)) {
      const s = units.toSI(x.value, x.unit_ucum)!;
      return { si: round12(s.si_value), unit: s.si_unit };
    }
    const o: Record<string, any> = {};
    for (const k of Object.keys(x)) o[k] = normalise(x[k], units);
    return o;
  }
  return typeof x === 'number' ? round12(x) : x;
}

export function conditionsKey(c: any, units: UnitTable): string {
  if (!c) return 'null';
  return canonicalJson(normalise({ t: c.table_defaults ?? {}, r: c.row ?? {}, s: c.by_statistic_overrides ?? {} }, units));
}

/** Compare a re-extracted reading with a stored version: same values after unit normalisation, same conditions. */
export function compareReading(v: VersionInfo, payload: any, ctx: ReplayContext): string[] {
  const why: string[] = [];
  const rec = v.content;
  const cit = payload.citation ?? {};
  if (cit.pdf_page !== rec.citation.pdf_page) why.push('different pdf_page');
  if (String(cit.table_id ?? '').trim() !== String(rec.citation.table_id).trim()) why.push('different table_id');
  const re = payload.re_extracted ?? {};
  if (re.grade !== undefined && re.grade !== rec.grade) why.push('different grade');
  const tol = ctx.policy.limits.si_relative_tolerance;
  for (const s of ['min', 'typ', 'max'] as const) {
    const a = rec.values[s];
    const b = re.values?.[s] ?? null;
    if (a === null && b === null) continue;
    if (a === null || b === null) {
      why.push(`${s} present in only one reading`);
      continue;
    }
    const sa = ctx.units.toSI(a.value, a.unit_ucum);
    const sb = ctx.units.toSI(b.value, b.unit_ucum);
    if (!sa || !sb) why.push(`${s}: unknown unit`);
    else if (sa.dimension !== sb.dimension) why.push(`${s}: different dimension`);
    else if (!relClose(sa.si_value, sb.si_value, tol)) why.push(`${s}: different value`);
  }
  if (Boolean(re.values?.symmetric) !== Boolean(rec.values.symmetric)) why.push('symmetric differs');
  if ((re.values?.measure ?? null) !== (rec.values.measure ?? null)) why.push('measure differs');
  if (conditionsKey(re.conditions, ctx.units) !== conditionsKey(rec.conditions, ctx.units)) why.push('different conditions');
  return why;
}

export interface VerifyEvaluation {
  ok: boolean;
  path?: 'A' | 'B';
  unmet: string[];
}

export function evaluateVerify(v: VersionInfo, caller: Principal, ctx: ReplayContext, attestors: Map<string, Set<string>>): VerifyEvaluation {
  if (v.base === 'verified') return { ok: true, unmet: [] };
  const common: string[] = [];
  if (v.superseded) common.push('this version has been superseded');
  if (v.base !== 'checked') common.push(`state is ${v.base}; needs an independent check first`);
  if (openDissent(v)) common.push('an open dissenting check exists');
  if (openDispute(v)) common.push('an open dispute exists');
  const good = v.checks.filter((c) => c.counted && c.verdict === 'match');
  const sha = v.content.citation.sha256;
  const att = attestors.get(sha) ?? new Set<string>();
  const authoritative = ctx.sources.some((s) => s.sha256 === sha && s.authoritative);
  const consensus = att.size >= 2;
  const pa = ctx.policy.promotion.verified_path_a;
  const a: string[] = [];
  if (good.length < pa.checks_required) a.push(`path A: ${good.length}/${pa.checks_required} agreeing independent checks`);
  const ops = new Set(good.map((c) => c.principal.operator_id));
  if (ops.size < pa.distinct_operators) a.push(`path A: ${ops.size}/${pa.distinct_operators} distinct operators`);
  const fams = new Set(good.map((c) => family(c.principal)).filter(Boolean));
  if (fams.size < pa.distinct_model_families) a.push(`path A: ${fams.size}/${pa.distinct_model_families} distinct declared model families`);
  if (!consensus && !authoritative) a.push('path A: source has no hash consensus (>=2 distinct operators) and is not authoritative');
  const b: string[] = [];
  const t = ctx.trust;
  if (!isTrusted(t, caller.operator_id)) b.push('path B: caller is not a trusted operator');
  if (!(isTrusted(t, v.author.operator_id) || good.some((c) => isTrusted(t, c.principal.operator_id)))) b.push('path B: neither the author nor a checker is a trusted operator');
  if (good.length < 1) b.push('path B: no independent matching check');
  const hashConfirmed = consensus || authoritative || [...att].some((o) => isTrusted(t, o));
  if (!hashConfirmed) b.push('path B: source hash not confirmed (no consensus, not authoritative, no trusted attestation)');
  if (common.length === 0 && a.length === 0) return { ok: true, path: 'A', unmet: [] };
  if (common.length === 0 && b.length === 0) return { ok: true, path: 'B', unmet: [] };
  return { ok: false, unmet: [...common, ...a, ...b] };
}

function settle(v: VersionInfo): void {
  if (v.base === 'extracted' && !openDissent(v) && !openDispute(v) && v.checks.some((c) => c.counted && c.verdict === 'match')) v.base = 'checked';
}

export function replay(events: HistoryEvent[], ctx: ReplayContext): ReplayResult {
  const R: ReplayResult = { versions: new Map(), attestors: new Map(), errors: [], warnings: [] };
  const err = (e: HistoryEvent, m: string) => R.errors.push(`audit #${e.seq} (${e.type}): ${m}`);
  const warn = (e: HistoryEvent, m: string) => R.warnings.push(`audit #${e.seq} (${e.type}): ${m}`);
  const strip = (rec: any) => {
    const { state: _s, disputed: _d, ...rest } = rec ?? {};
    return rest;
  };
  const attest = (sha: string, op: string) => {
    if (!R.attestors.has(sha)) R.attestors.set(sha, new Set());
    R.attestors.get(sha)!.add(op);
  };
  const push = (e: HistoryEvent, specId: string, content: any, base: VersionInfo['base'], author: Principal, carry?: VersionInfo) => {
    const list = R.versions.get(specId) ?? [];
    const v: VersionInfo = {
      spec_id: specId,
      version: list.length + 1,
      content,
      author,
      created_seq: e.seq,
      base,
      superseded: false,
      checks: carry ? carry.checks.map((c) => ({ ...c })) : [],
      disputes: [],
    };
    if (list.length) list[list.length - 1].superseded = true;
    list.push(v);
    R.versions.set(specId, list);
    return v;
  };

  for (const e of events) {
    const p = e.payload ?? {};
    // who wrote this? A forged, unsigned (after the cutoff), unknown-key or revoked-key event has no effect on state.
    const id = verifyIdentity(e, ctx.registry);
    if (id.kind === 'invalid') { err(e, `identity: ${id.error}`); continue; }
    const legacy = id.kind === 'legacy';
    if (legacy && (e.type === 'verify' || e.type === 'resolve' || e.type === 'revert')) { err(e, `a legacy unsigned event cannot ${e.type}; sign it with an operator key`); continue; }
    switch (e.type) {
      case 'add_source':
      case 'attest_source':
        if (typeof p.sha256 === 'string') attest(p.sha256, e.principal.operator_id);
        else err(e, 'payload.sha256 missing');
        break;
      case 'add_part':
        break;
      case 'create': {
        if (R.versions.has(p.spec_id)) { err(e, `${p.spec_id} already exists (use edit)`); break; }
        if (p.record?.spec_id !== p.spec_id || p.record?.version !== 1) { err(e, 'record.spec_id/version must match payload and be 1'); break; }
        push(e, p.spec_id, strip(p.record), 'extracted', e.principal);
        break;
      }
      case 'edit': {
        const cur = currentVersion(R, p.spec_id);
        if (!cur) { err(e, `${p.spec_id} does not exist`); break; }
        if (cur.version !== p.base_version) { err(e, `stale base_version ${p.base_version} for ${p.spec_id} (current ${cur.version})`); break; }
        if (p.record?.spec_id !== p.spec_id || p.record?.version !== cur.version + 1) { err(e, `record.version must be ${cur.version + 1}`); break; }
        push(e, p.spec_id, strip(p.record), 'extracted', e.principal);
        break;
      }
      case 'revert': {
        const list = R.versions.get(p.spec_id);
        const cur = list?.[list.length - 1];
        const target = list?.[(p.restore_version ?? 0) - 1];
        if (!cur || !target) { err(e, `unknown spec or version for revert of ${p.spec_id}`); break; }
        const op = e.principal.operator_id;
        const allowed = isMaintainer(ctx.trust, op) || (isTrusted(ctx.trust, op) && cur.author.operator_id === op);
        if (!allowed) { err(e, `operator ${op} may not revert (maintainer, or trusted operator on own edits)`); break; }
        if (p.record?.version !== cur.version + 1) { err(e, `record.version must be ${cur.version + 1}`); break; }
        const restored = { ...target.content, version: cur.version + 1 };
        if (canonicalJson(strip(p.record)) !== canonicalJson(restored)) { err(e, 'reverted record content does not equal the restored version'); break; }
        push(e, p.spec_id, restored, target.base, target.author, target);
        break;
      }
      case 'check': {
        const list = R.versions.get(p.spec_id);
        const v = list?.[(p.record_version ?? 0) - 1];
        if (!v) { err(e, `unknown version ${p.spec_id} v${p.record_version}`); break; }
        const reasons: string[] = [];
        const a = v.author;
        const pr = e.principal;
        if (pr.operator_id === a.operator_id) reasons.push('same operator as the author');
        if (pr.credential === a.credential) reasons.push('same credential as the author');
        if (pr.run_id === a.run_id) reasons.push('same run_id as the author');
        for (const c of v.checks) {
          if (c.principal.operator_id === pr.operator_id) reasons.push('operator already checked this version');
          if (c.principal.credential === pr.credential) reasons.push('credential already checked this version');
          if (c.principal.run_id === pr.run_id) reasons.push('run_id already checked this version');
        }
        if (p.citation?.sha256 !== v.content.citation.sha256) reasons.push('sha256 differs from the record citation');
        if (v.superseded) reasons.push('version is superseded');
        const diffs = compareReading(v, p, ctx);
        const verdict: 'match' | 'mismatch' = p.mode === 'check' && diffs.length === 0 ? 'match' : 'mismatch';
        if (legacy) reasons.push('legacy unsigned event (predates operator signing) is never an independent check');
        const counted = reasons.length === 0;
        if (!counted) warn(e, `not counted: ${[...new Set(reasons)].join('; ')}`);
        v.checks.push({ seq: e.seq, principal: pr, verdict, counted, ...(legacy ? { legacy } : {}), reasons: [...new Set(reasons)], resolved: false });
        settle(v);
        break;
      }
      case 'verify': {
        const v = currentVersion(R, p.spec_id);
        if (!v || v.version !== p.record_version) { err(e, `verify targets a missing or non-current version of ${p.spec_id}`); break; }
        if (v.base === 'verified') { warn(e, 'already verified'); break; }
        const ev = evaluateVerify(v, e.principal, ctx, R.attestors);
        if (!ev.ok) { err(e, `verify of ${p.spec_id} v${v.version} lacks evidence: ${ev.unmet.join('; ')}`); break; }
        v.base = 'verified';
        v.verified_by = e.principal;
        break;
      }
      case 'dispute': {
        const sid = p.target?.spec_id;
        if (!sid) break; // source or part disputes carry no record state in v0.1
        const list = R.versions.get(sid);
        const v = p.target.record_version ? list?.[p.target.record_version - 1] : list?.[list.length - 1];
        if (!v) { err(e, `dispute targets unknown record ${sid}`); break; }
        v.disputes.push({ seq: e.seq, principal: e.principal, resolved: false });
        break;
      }
      case 'resolve': {
        if (!isMaintainer(ctx.trust, e.principal.operator_id)) { err(e, `operator ${e.principal.operator_id} is not a maintainer`); break; }
        let found = false;
        for (const list of R.versions.values())
          for (const v of list) {
            let hit = false;
            for (const c of v.checks) if (c.seq === p.ref) { c.resolved = true; hit = true; }
            for (const d of v.disputes) if (d.seq === p.ref) { d.resolved = true; hit = true; }
            if (hit) { found = true; settle(v); }
          }
        if (!found) warn(e, `resolve ref ${p.ref} matches no check or dispute on a record`);
        break;
      }
      // Service events (identity checked above: signed by a key in service_keys) never touch a record, its state or the disputed overlay.
      case 'snapshot_marker':
        if (!(Number.isInteger(p.last_seq) && p.last_seq < e.seq)) err(e, 'payload.last_seq must be an earlier seq');
        break;
      case 'rebuild_marker':
        if (!(Number.isInteger(p.replayed_from_seq) && Number.isInteger(p.replayed_to_seq) && p.replayed_from_seq <= p.replayed_to_seq + 1 && p.replayed_to_seq < e.seq)) err(e, 'payload needs replayed_from_seq <= replayed_to_seq + 1 (an empty replay) and replayed_to_seq < this seq');
        break;
      default:
        err(e, `unknown event type ${(e as any).type}`);
    }
  }
  return R;
}
