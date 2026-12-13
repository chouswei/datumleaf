import { versionDisputed, versionState, type ReplayResult, type VersionInfo } from './promotion.js';
import type { Principal, Source, State } from './types.js';

export const STATE_ORDER: Record<State, number> = { extracted: 0, checked: 1, verified: 2 };

export interface Confidence {
  /** counted (independent) checks that agree */
  independent_checks: number;
  /** open counted dissenting checks */
  dissenting_checks: number;
  /** every check kept in the log for this version, counted or not */
  checks_logged: number;
  /** distinct operators of the agreeing independent checks */
  operators: string[];
  /** distinct declared model families of the agreeing independent checks (self-declared) */
  model_families: string[];
  author_operator: string;
  author_model_family: string | null;
  /** >= 2 distinct operators attested the same sha256 */
  hash_consensus: boolean;
  source_attestations: number;
  source_authoritative: boolean;
}

const fam = (p: Principal) => p.agent_attestation?.model_family?.trim().toLowerCase() || null;

/** Evidence summary of one record version (SCOPE 10.1: independent-check count, operator and model-family spread, hash consensus). */
export function confidenceOf(v: VersionInfo, R: Pick<ReplayResult, 'attestors'>, sources: Pick<Source, 'sha256' | 'authoritative'>[]): Confidence {
  const good = v.checks.filter((c) => c.counted && c.verdict === 'match');
  const sha = v.content.citation.sha256;
  const att = R.attestors.get(sha) ?? new Set<string>();
  return {
    independent_checks: good.length,
    dissenting_checks: v.checks.filter((c) => c.counted && c.verdict === 'mismatch' && !c.resolved).length,
    checks_logged: v.checks.length,
    operators: [...new Set(good.map((c) => c.principal.operator_id))].sort(),
    model_families: [...new Set(good.map((c) => fam(c.principal)).filter((f): f is string => !!f))].sort(),
    author_operator: v.author.operator_id,
    author_model_family: fam(v.author),
    hash_consensus: att.size >= 2,
    source_attestations: att.size,
    source_authoritative: sources.some((s) => s.sha256 === sha && s.authoritative),
  };
}

/** `state` plus the disputed overlay as readers see them. */
export function stateView(v: VersionInfo): { state: State; disputed: boolean } {
  return { state: versionState(v), disputed: versionDisputed(v) };
}
