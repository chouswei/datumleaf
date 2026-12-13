// Fake test store: manufacturer "Example Corp", host example.com. Never real specs.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PACKAGE_ROOT, conditionsHash, type PartFile } from '../../src/core/index.js';
import { createServer } from '../../src/server/server.js';
import { SHA, addSource as addSourceEvent, chain, citation, create, part, principal, record, source } from './factory.js';
import { keyFileFor, operatorEntries } from './keys.js';

export const seed = principal('seed', 'claude');
const AT = '2026-01-01T00:00:00.000Z';

export const REC0 = record({}, seed); // ex.ex1000/high/vref.tempco/ta25: typ 2.5, max 3 ppm/Cel at 25 Cel
const c85 = { table_defaults: { ambient_temperature: { value: 85, unit_ucum: 'Cel' } }, row: {}, by_statistic_overrides: {}, condition_text: 'TA = 85 C (fake)' };
export const REC1100 = record({
  spec_id: `ex.ex1100/high/vref.tempco/ta85@${conditionsHash(c85)}`, conditions: c85,
  values: { min: null, typ: { value: 4, unit_ucum: '[ppm]/Cel', si_value: 4e-6, si_unit: '1/K' }, max: { value: 6, unit_ucum: '[ppm]/Cel', si_value: 6e-6, si_unit: '1/K' }, symmetric: false, limit_kind: { typ: 'typical', max: 'guaranteed' } },
}, seed);

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function writeJson(dir: string, rel: string, data: unknown) {
  const p = path.join(dir, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
}

/** A temp git repo on branch `work` holding a copy of schema/vocab/config and a tiny fake store. */
export function makeStore(branch = 'work'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-test-'));
  for (const d of ['schema', 'vocab', 'config']) cpSync(path.join(PACKAGE_ROOT, d), path.join(dir, d), { recursive: true });
  writeJson(dir, 'config/operators.json', { operators: operatorEntries() });
  const events = chain([addSourceEvent(seed), create(seed, REC0), create(seed, REC1100)]);
  writeJson(dir, 'data/sources/ex-ds-1.json', source({ attestations: [{ operator_id: 'seed', at: AT }], retrieved_at: '2026-01-01', status: 'current' }));
  const f = (p: PartFile['part'], records: PartFile['records']): PartFile => ({ schema_version: '0.1', part: p, records });
  writeJson(dir, 'data/parts/ex/ex1000.json', f(part(), [REC0]));
  writeJson(dir, 'data/parts/ex/ex1100.json', f(part({ id: 'ex.ex1100', family: 'EX1100', orderables: [{ mpn: 'EX1100-H', grade: 'high', citation: citation({ row_label: 'Fake ordering table' }) }] }), [REC1100]));
  writeJson(dir, 'data/parts/ex/ex2000.json', f(part({ id: 'ex.ex2000', family: 'EX2000', coverage: 'no_source', grades: [], orderables: [] }), []));
  mkdirSync(path.join(dir, 'data/history'), { recursive: true });
  writeFileSync(path.join(dir, 'data/history/audit.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  sh(dir, 'init', '-q', '-b', branch);
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'fixture');
  return dir;
}

export const commitCount = (dir: string) => Number(sh(dir, 'rev-list', '--count', 'HEAD').trim());
export const auditLines = (dir: string) => readFileSync(path.join(dir, 'data/history/audit.jsonl'), 'utf8').split('\n').filter(Boolean).length;
export const dirty = (dir: string) => sh(dir, 'status', '--porcelain').trim();

export function setTrust(dir: string, trust: { maintainers?: string[]; trusted_operators?: string[] }) {
  writeJson(dir, 'config/trust.json', { maintainers: [], trusted_operators: [], ...trust });
  sh(dir, 'add', '-A');
  sh(dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'trust');
}

export interface Who { op: string; family?: string; run?: string }
let n = 0;

export function attestation(w: Who, sha = SHA) {
  const run = w.run ?? `run-${w.op}`;
  return { operator_id: w.op, agent_label: `agent-${w.op}`, model_family: w.family ?? 'claude', model_id: `${w.family ?? 'claude'}-test`, client_version: '0.0.0', run_id: run, accessed_pdf_sha256: sha };
}

/** idempotency_key, agent_attestation, run_id and declaration for one write */
export function ids(w: Who, key?: string) {
  return { idempotency_key: key ?? `key-${++n}`, agent_attestation: attestation(w), run_id: w.run ?? `run-${w.op}`, declaration: { facts_only: true, no_distributor_data: true } };
}

export const bob: Who = { op: 'bob', family: 'gpt' };
export const carol: Who = { op: 'carol', family: 'gemini' };
export const dave: Who = { op: 'dave', family: 'claude' };
export const erin: Who = { op: 'erin', family: 'llama' };

async function link(dataDir: string, keyFile: string) {
  const server = createServer({ dataDir, keyFile });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, server };
}

/**
 * One MCP server per signing key, as in real use (one key file per server). Unpinned: each call is routed to the server
 * whose key belongs to agent_attestation.operator_id (the operator's key name may be given as `key` in a call's options).
 * Pinned (`pinnedKey`): every call goes to that one key's server, whoever the attestation names.
 */
export async function connect(dir: string, pinnedKey: string | null = null) {
  const servers = new Map<string, Awaited<ReturnType<typeof link>>>();
  const serverFor = async (key: string) => {
    let s = servers.get(key);
    if (!s) servers.set(key, (s = await link(dir, keyFileFor(key))));
    return s;
  };
  const first = await serverFor(pinnedKey ?? 'bob');
  const callAs = async (key: string, name: string, args: Record<string, unknown>): Promise<any> => {
    const res: any = await (await serverFor(key)).client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? '';
    try {
      return JSON.parse(text);
    } catch {
      return { ok: false, protocol_error: text };
    }
  };
  const call = (name: string, args: Record<string, unknown>): Promise<any> => callAs(pinnedKey ?? String((args as any).agent_attestation?.operator_id ?? 'bob'), name, args);
  return { client: first.client, server: first.server, call, callAs, close: () => Promise.all([...servers.values()].flatMap((s) => [s.client.close(), s.server.close()])) };
}

/** check_record arguments that re-read REC0 exactly (override fields to dissent) */
export function checkArgs(w: Who, over: Record<string, any> = {}, specId = REC0.spec_id, version = 1) {
  return {
    spec_id: specId, record_version: version, mode: 'check',
    re_extracted: {
      values: { typ: { value: 2.5, unit: '[ppm]/Cel' }, max: { value: 3, unit: '[ppm]/Cel' } },
      conditions: { table_defaults: { ambient_temperature: { value: 25, unit_ucum: 'Cel' } }, row: {}, by_statistic_overrides: {}, condition_text: 'TA = 25 C (fake)' },
    },
    citation: { source_id: 'ex-ds-1', sha256: SHA, pdf_page: 4, table_id: 'Table 5 Fake Electrical Characteristics', row_label: 'Fake drift, high grade' },
    ...ids(w), ...over,
  };
}

export const specCitation = () => ({ ...citation(), quote: undefined });
