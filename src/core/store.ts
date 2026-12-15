import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from './schemas.js';
import { parseAudit } from './history.js';
import { buildRegistry, type OperatorRegistry, type OperatorsConfig } from './identity.js';
import { UnitTable } from './units.js';
import type { HistoryEvent, HostLists, ParamDef, PartFile, Policy, Source, Trust } from './types.js';

export interface LoadedFile<T> {
  /** repo-relative path with forward slashes */
  file: string;
  data: T;
}

/** Everything a data store holds: part files, source files and the global audit log. */
export interface StoreData {
  parts: LoadedFile<PartFile>[];
  sources: LoadedFile<Source>[];
  events: HistoryEvent[];
  /** problems found while reading (unparseable JSON etc.) as one-line errors */
  loadErrors: { file: string; message: string }[];
}

/** The files the service loads from git at start, whatever the data store: vocabulary, units, policy, trust, hosts, operator keys. */
export interface StoreConfig {
  params: Map<string, ParamDef>;
  units: UnitTable;
  policy: Policy;
  trust: Trust;
  hosts: HostLists;
  /** operator public keys and the legacy-unsigned cutoff (config/operators.json) */
  operators: OperatorsConfig;
  registry: OperatorRegistry;
}

export interface Store extends StoreData, StoreConfig {
  root: string;
}

function readJson(p: string): any {
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** Read a config file from the data root, falling back to the bundled copy. */
function cfg(root: string, rel: string): any {
  const p = path.join(root, rel);
  return readJson(existsSync(p) ? p : path.join(PACKAGE_ROOT, rel));
}

function listJson(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listJson(p));
    else if (e.name.endsWith('.json')) out.push(p);
  }
  return out.sort();
}

/** The operator registry of a data root (config/operators.json, falling back to the bundled copy). */
export function loadRegistry(root: string): OperatorRegistry {
  return buildRegistry(cfg(root, 'config/operators.json') as OperatorsConfig);
}

/** Vocabulary, units, policy, trust, hosts and operator keys of a data root (each falling back to the bundled copy). */
export function loadConfig(root: string): StoreConfig {
  const vocab = cfg(root, 'vocab/parameters.json');
  const unitsDoc = cfg(root, 'vocab/units.json');
  const operators = cfg(root, 'config/operators.json') as OperatorsConfig;
  return {
    params: new Map<string, ParamDef>((vocab.parameters as ParamDef[]).map((p) => [p.id, p])),
    units: new UnitTable(unitsDoc.units),
    policy: cfg(root, 'config/policy.json'),
    trust: cfg(root, 'config/trust.json'),
    hosts: cfg(root, 'config/hosts.json'),
    operators,
    registry: buildRegistry(operators),
  };
}

/** Part files, source files and the audit log of a data root, read from disk in one pass. */
export function loadData(root: string): StoreData {
  const loadErrors: StoreData['loadErrors'] = [];
  const rel = (p: string) => path.relative(root, p).split(path.sep).join('/');
  const load = <T>(dir: string): LoadedFile<T>[] =>
    listJson(path.join(root, dir)).flatMap((p) => {
      try {
        return [{ file: rel(p), data: readJson(p) as T }];
      } catch (e) {
        loadErrors.push({ file: rel(p), message: `not valid JSON: ${(e as Error).message}` });
        return [];
      }
    });
  const auditPath = path.join(root, 'data', 'history', 'audit.jsonl');
  let events: HistoryEvent[] = [];
  if (existsSync(auditPath)) {
    const parsed = parseAudit(readFileSync(auditPath, 'utf8'));
    events = parsed.events;
    for (const m of parsed.errors) loadErrors.push({ file: 'data/history/audit.jsonl', message: m });
  }
  return { parts: load<PartFile>('data/parts'), sources: load<Source>('data/sources'), events, loadErrors };
}

export function loadStore(root: string): Store {
  return { root, ...loadConfig(root), ...loadData(root) };
}
