import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from '../core/schemas.js';

/**
 * config/memnet.json: the MemNet version Datumleaf is pinned to, the server settings it needs, and how to reach the
 * product gateway. The pin is a placeholder until a MemNet build containing #343, #344 and #346 is chosen (issue #17),
 * and `checkMemnetConfig` refuses the file until it is set, so nothing can talk to an unpinned MemNet by accident.
 */

/** MemNet PRs the pinned version must contain (issue #17). */
export const REQUIRED_MEMNET_PRS = [343, 344, 346] as const;

/** The server settings Datumleaf needs (docs/BACKEND-MEMNET.md section 8a). */
export const REQUIRED_SERVER_SETTINGS: Readonly<Record<string, string>> = {
  MEMNET_PERSIST: 'full',
  MEMNET_SAVE_ON_EXPIRE: '1',
  MEMNET_RELOAD_EXPIRED: '1',
};

export interface MemnetVersionPin {
  /** "release" (a tag such as v0.23.0) or "commit" (a MemNet master commit, 40 hex digits); "UNSET" until chosen */
  kind: 'release' | 'commit' | 'UNSET';
  ref: string;
  /** MemNet PRs this version contains; must include every one of REQUIRED_MEMNET_PRS */
  requires: number[];
  /** how containment was shown, e.g. the gh api compare command and its result */
  evidence: string | null;
  note?: string;
}

export interface MemnetConfig {
  version_pin: MemnetVersionPin;
  server_settings: Record<string, string>;
  durable_writes: boolean;
  transport: 'http';
  /** the shared MemNet front desk: `POST http://<host>:<port><path>` with a bearer credential */
  gateway: { host: string; port: number; path?: string; credential_env: string; timeout_ms: number };
  session_ttl_minutes: number;
  read_page_size: number;
}

export class MemnetConfigError extends Error {}

export const MEMNET_CONFIG_PATH = path.join(PACKAGE_ROOT, 'config', 'memnet.json');

/** Problems with the version pin; empty when it is set and well formed. */
export function pinProblems(pin: MemnetVersionPin | undefined): string[] {
  if (!pin || typeof pin !== 'object') return ['version_pin is missing'];
  if (pin.kind === 'UNSET') {
    return [`the MemNet version pin is not set yet (config/memnet.json version_pin): no MemNet release contains #${REQUIRED_MEMNET_PRS.join(', #')} yet; pin the first release that does, or a master commit containing #346, and record the evidence`];
  }
  const out: string[] = [];
  if (pin.kind === 'release' && !/^v\d+\.\d+\.\d+$/.test(pin.ref)) out.push(`version_pin.ref ${JSON.stringify(pin.ref)} is not a release tag like v0.23.0`);
  else if (pin.kind === 'commit' && !/^[0-9a-f]{40}$/.test(pin.ref)) out.push(`version_pin.ref ${JSON.stringify(pin.ref)} is not a full 40-digit commit`);
  else if (pin.kind !== 'release' && pin.kind !== 'commit') out.push(`version_pin.kind must be "release" or "commit", got ${JSON.stringify(pin.kind)}`);
  const missing = REQUIRED_MEMNET_PRS.filter((n) => !(pin.requires ?? []).includes(n));
  if (missing.length) out.push(`version_pin.requires does not list MemNet #${missing.join(', #')}`);
  if (!pin.evidence || !pin.evidence.trim()) out.push('version_pin.evidence is empty: record how the pinned version was shown to contain the fixes');
  return out;
}

/** Every problem with a MemNet config; empty when the client may use it. */
export function memnetConfigProblems(c: MemnetConfig): string[] {
  const out = [...pinProblems(c.version_pin)];
  for (const [k, v] of Object.entries(REQUIRED_SERVER_SETTINGS)) {
    if (c.server_settings?.[k] !== v) out.push(`server_settings.${k} must be ${JSON.stringify(v)}`);
  }
  if (c.durable_writes !== true) out.push('durable_writes must be true: every write is mutate --durable');
  if (c.transport !== 'http') out.push('transport must be "http" (the shared MemNet front desk speaks HTTP POST; the raw TCP client was removed)');
  const g = c.gateway;
  if (!g || typeof g.host !== 'string' || !g.host) out.push('gateway.host is missing');
  if (g && g.path !== undefined && (typeof g.path !== 'string' || !g.path.startsWith('/'))) out.push('gateway.path must start with "/" (the front desk route is /gateway)');
  if (!g || !Number.isInteger(g.port) || g.port < 1 || g.port > 65535) out.push('gateway.port must be set to a TCP port (1 to 65535)');
  if (!g || !/^[A-Z][A-Z0-9_]*$/.test(g.credential_env ?? '')) out.push('gateway.credential_env must name an environment variable');
  if (!Number.isInteger(c.session_ttl_minutes) || c.session_ttl_minutes < 1 || c.session_ttl_minutes > 1440) out.push('session_ttl_minutes must be 1 to 1440');
  if (!Number.isInteger(c.read_page_size) || c.read_page_size < 1 || c.read_page_size > 500) out.push('read_page_size must be 1 to 500 (gql_read LIMIT)');
  return out;
}

export function readMemnetConfig(file = MEMNET_CONFIG_PATH): MemnetConfig {
  return JSON.parse(readFileSync(file, 'utf8')) as MemnetConfig;
}

/** Read and check config/memnet.json. Throws, listing every problem, while the pin is unset or anything is wrong. */
export function loadMemnetConfig(file = MEMNET_CONFIG_PATH): MemnetConfig {
  const c = readMemnetConfig(file);
  const problems = memnetConfigProblems(c);
  if (problems.length) throw new MemnetConfigError(`config/memnet.json cannot be used: ${problems.join('; ')}`);
  return c;
}
