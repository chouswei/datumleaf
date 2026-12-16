/**
 * Hosted service settings (#21), read from the environment. The MemNet gateway and the name of its credential variable
 * come from config/memnet.json (loadMemnetConfig), so here MemNet is only switched on or off with DATUMLEAF_MEMNET=1;
 * the credential is never read, stored or printed by this module. Problems name the variable, never its value.
 */

export interface HostedConfig {
  port: number;
  bind: string;
  dataDir: string;
  dbFile: string;
  snapshotDir: string;
  /** true when DATUMLEAF_MEMNET=1: startHosted then mirrors to MemNet through loadMemnetConfig() */
  memnet: boolean;
  maxBodyBytes: number;
  checkEveryMs: number;
}

export type HostedConfigResult = { ok: true; config: HostedConfig } | { ok: false; problems: string[] };

export const HOSTED_DEFAULTS = {
  port: 8787,
  bind: '127.0.0.1',
  maxBodyBytes: 1024 * 1024,
  checkEveryMs: 10_000,
} as const;

/** The value of a variable, or undefined when it is unset or empty. */
function value(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
}

function required(env: NodeJS.ProcessEnv, name: string, problems: string[]): string {
  const v = value(env, name);
  if (v === undefined) problems.push(`${name} is required and not set`);
  return v ?? '';
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number, problems: string[]): number {
  const v = value(env, name);
  if (v === undefined) return fallback;
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    problems.push(`${name} must be a whole number from ${min} to ${max}`);
    return fallback;
  }
  return n;
}

export function hostedConfigFromEnv(env: NodeJS.ProcessEnv): HostedConfigResult {
  const problems: string[] = [];
  const dataDir = required(env, 'DATUMLEAF_DATA_DIR', problems);
  const dbFile = required(env, 'DATUMLEAF_DB', problems);
  const snapshotDir = required(env, 'DATUMLEAF_SNAPSHOT_DIR', problems);
  const port = integer(env, 'DATUMLEAF_PORT', HOSTED_DEFAULTS.port, 0, 65535, problems);
  const bind = value(env, 'DATUMLEAF_BIND') ?? HOSTED_DEFAULTS.bind;
  const maxBodyBytes = integer(env, 'DATUMLEAF_MAX_BODY_BYTES', HOSTED_DEFAULTS.maxBodyBytes, 1, Number.MAX_SAFE_INTEGER, problems);
  const checkEveryMs = integer(env, 'DATUMLEAF_CHECK_EVERY_MS', HOSTED_DEFAULTS.checkEveryMs, 1, 2_147_483_647, problems);
  const memnetRaw = value(env, 'DATUMLEAF_MEMNET');
  if (memnetRaw !== undefined && memnetRaw !== '0' && memnetRaw !== '1') problems.push('DATUMLEAF_MEMNET must be 1 (on) or 0 (off)');
  const memnet = memnetRaw === '1';
  if (problems.length) return { ok: false, problems };
  return { ok: true, config: { port, bind, dataDir, dbFile, snapshotDir, memnet, maxBodyBytes, checkEveryMs } };
}
