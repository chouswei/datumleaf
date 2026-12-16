// Hosted config (#21): hostedConfigFromEnv in src/service/config.ts. Probe written before the code, against the hosted
// API fact row and its amendment: memnet is a boolean set by DATUMLEAF_MEMNET=1 (default off); the MemNet gateway and
// credential env name come from config/memnet.json, and the credential is never stored or printed. Problems name the
// variable, never a value. Every env here is a plain object; process.env is not read or changed. Fake values only.
import { describe, expect, it } from 'vitest';
import { readMemnetConfig } from '../src/memnet/config.js';
import { hostedConfigFromEnv } from '../src/service/config.js';

const REQUIRED = {
  DATUMLEAF_DATA_DIR: '/tmp/datumleaf-cfg-data-marker-a1',
  DATUMLEAF_DB: '/tmp/datumleaf-cfg-db-marker-b2/datumleaf.db',
  DATUMLEAF_SNAPSHOT_DIR: '/tmp/datumleaf-cfg-snap-marker-c3',
} as const;

const problemsOf = (env: Record<string, string>): string[] => {
  const r = hostedConfigFromEnv(env);
  expect(r.ok).toBe(false);
  return r.ok ? [] : r.problems;
};

describe('hostedConfigFromEnv', () => {
  it('fills the defaults when only the required variables are set', () => {
    const r = hostedConfigFromEnv({ ...REQUIRED });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config).toMatchObject({
      port: 8787, bind: '127.0.0.1', dataDir: REQUIRED.DATUMLEAF_DATA_DIR, dbFile: REQUIRED.DATUMLEAF_DB, snapshotDir: REQUIRED.DATUMLEAF_SNAPSHOT_DIR,
      maxBodyBytes: 1024 * 1024, checkEveryMs: 10_000,
    });
    expect(r.config.memnet ?? false).toBe(false); // MemNet off by default
  });

  it('takes every variable when set', () => {
    const r = hostedConfigFromEnv({
      ...REQUIRED, DATUMLEAF_PORT: '9090', DATUMLEAF_BIND: '0.0.0.0', DATUMLEAF_MAX_BODY_BYTES: '2048', DATUMLEAF_CHECK_EVERY_MS: '500', DATUMLEAF_MEMNET: '1',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config).toMatchObject({ port: 9090, bind: '0.0.0.0', maxBodyBytes: 2048, checkEveryMs: 500, memnet: true });
  });

  it('keeps MemNet off unless DATUMLEAF_MEMNET is 1', () => {
    for (const v of [undefined, '0', '']) {
      const r = hostedConfigFromEnv({ ...REQUIRED, ...(v === undefined ? {} : { DATUMLEAF_MEMNET: v }) });
      expect(r.ok, String(v)).toBe(true);
      if (r.ok) expect(r.config.memnet ?? false, String(v)).toBe(false);
    }
  });

  it.each(Object.keys(REQUIRED))('refuses a missing %s with a problem naming it', (name) => {
    const env: Record<string, string> = { ...REQUIRED };
    delete env[name];
    const problems = problemsOf(env);
    expect(problems.some((p) => p.includes(name))).toBe(true);
    for (const other of Object.keys(REQUIRED).filter((n) => n !== name)) expect(problems.join('\n')).not.toContain(other);
  });

  it('reports every missing required variable at once', () => {
    const problems = problemsOf({});
    for (const name of Object.keys(REQUIRED)) expect(problems.some((p) => p.includes(name)), name).toBe(true);
  });

  it.each([
    ['DATUMLEAF_PORT', ['abc', '-1', '70000', '80.5', '12abc']],
    ['DATUMLEAF_MAX_BODY_BYTES', ['abc', '0', '-5', '1.5']],
    ['DATUMLEAF_CHECK_EVERY_MS', ['abc', '0', '-100', '2.5']],
  ])('refuses a bad number in %s, naming the variable', (name, values) => {
    for (const v of values) {
      const problems = problemsOf({ ...REQUIRED, [name]: v });
      expect(problems.some((p) => p.includes(name)), `${name}=${v}`).toBe(true);
    }
  });

  it('never puts a value in a problem', () => {
    const env = {
      ...REQUIRED,
      DATUMLEAF_PORT: 'port-value-marker-d4', DATUMLEAF_MAX_BODY_BYTES: 'body-value-marker-e5', DATUMLEAF_CHECK_EVERY_MS: 'check-value-marker-f6',
    };
    const problems = problemsOf(env);
    expect(problems.length).toBeGreaterThanOrEqual(3);
    const text = problems.join('\n');
    for (const v of Object.values(env)) expect(text).not.toContain(v);
    // with a required variable missing too, the others' values still stay out
    const { DATUMLEAF_DB: _db, ...noDb } = env;
    const text2 = problemsOf(noDb).join('\n');
    for (const v of Object.values(noDb)) expect(text2).not.toContain(v);
  });

  it('never stores or prints the MemNet credential', () => {
    const credentialEnv = readMemnetConfig().gateway.credential_env;
    const secret = 'fake-memnet-credential-marker-g7';
    const ok = hostedConfigFromEnv({ ...REQUIRED, DATUMLEAF_MEMNET: '1', [credentialEnv]: secret });
    expect(ok.ok).toBe(true);
    expect(JSON.stringify(ok)).not.toContain(secret);
    const bad = hostedConfigFromEnv({ DATUMLEAF_MEMNET: '1', DATUMLEAF_PORT: 'nope', [credentialEnv]: secret });
    expect(bad.ok).toBe(false);
    expect(JSON.stringify(bad)).not.toContain(secret);
  });
});
