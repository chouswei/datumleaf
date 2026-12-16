import { existsSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalJson } from '../core/canonical.js';
import { GitStore } from '../core/git-store.js';
import { verifyChain } from '../core/history.js';
import { currentVersion, replay, versionDisputed, versionState } from '../core/promotion.js';
import { loadConfig } from '../core/store.js';
import { MemnetClient } from '../memnet/client.js';
import { loadMemnetConfig } from '../memnet/config.js';
import { MemnetMirrorTarget } from '../memnet/mirror-target.js';
import { HttpGatewayTransport, credentialFromEnv } from '../memnet/transport.js';
import { Mirror, type MirrorTarget } from '../service/mirror.js';
import { SqliteStore } from '../sqlite/store.js';

const USAGE = `usage: tsx src/cli/rebuild.ts --db <file> (--part <id> | --hot)
       tsx src/cli/rebuild.ts --from-snapshot <dir> --db <file>

Rebuild what can be rebuilt (#19). SQLite is the authority; MemNet holds hot parts as a cache.

  --db <file> --part <id>       reload one part from SQLite into MemNet (through Mirror) and record its mirror
  --db <file> --hot             reload every hot part (every part with a mirror row), e.g. after MemNet restarted
  --from-snapshot <dir> --db <file>
                                build a new SQLite db from a git data checkout (GitStore(dir).snapshot()), then run
                                the replay check: the audit log chains, and replaying it gives the stored records.
                                An existing non-empty db is refused; a failed rebuild removes the db it made.

MemNet is reached through config/memnet.json and the credential in its gateway.credential_env variable.
Exit 0 ok, 1 refused or failed, 2 usage.`;

export interface RebuildIo {
  out(s: string): void;
  err(s: string): void;
  /** the mirror target; when absent a MemnetMirrorTarget is built from config/memnet.json */
  target?: MirrorTarget;
}

export interface RebuildResult {
  parts: number;
  events: number;
  errors: string[];
}

const consoleIo: RebuildIo = { out: (s) => console.log(s), err: (s) => console.error(s) };
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const nonEmptyFile = (f: string): boolean => existsSync(f) && statSync(f).size > 0;

/** Remove a db file and its WAL sidecars. */
function removeDb(dbFile: string): void {
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) rmSync(f, { force: true });
}

/**
 * Build a new SQLite db at `dbFile` from the git data checkout `dir`, then check it: the stored log chains
 * (verifyChain), every stored part equals the snapshot's, and replaying the stored log (core promotion replay) gives
 * each stored record's version, state, disputed overlay and content, as `npm run validate` demands of the files.
 * An existing non-empty db is refused and left untouched. When the import or the check fails, the db this call made
 * is removed, so a retry starts clean.
 */
export async function rebuildFromSnapshot(dir: string, dbFile: string): Promise<RebuildResult> {
  const root = path.resolve(dir);
  if (nonEmptyFile(dbFile) || nonEmptyFile(`${dbFile}-wal`)) {
    return { parts: 0, events: 0, errors: [`refused: ${dbFile} exists and is not empty; rebuild into a new file`] };
  }
  if (!existsSync(path.join(root, 'data'))) return { parts: 0, events: 0, errors: [`refused: ${root} holds no data/ directory`] };

  const snap = await new GitStore(root).snapshot();
  const result: RebuildResult = { parts: snap.parts.length, events: snap.events.length, errors: [] };
  for (const l of snap.loadErrors) result.errors.push(`${l.file}: ${l.message}`);
  for (const m of verifyChain(snap.events)) result.errors.push(`data/history/audit.jsonl: ${m}`);
  if (result.errors.length) return result;

  let store: SqliteStore | undefined;
  try {
    store = SqliteStore.open(dbFile);
    store.setWritable(false, 'rebuild: the db is being built from a snapshot');
    await store.importData(snap);
    result.errors.push(...(await replayCheck(store, snap.parts, root)));
  } catch (e) {
    result.errors.push(`import failed: ${message(e)}`);
  } finally {
    store?.close();
  }
  if (result.errors.length) removeDb(dbFile);
  return result;
}

/** The replay check on a freshly imported store; one line per problem, naming the part and spec where there is one. */
async function replayCheck(store: SqliteStore, snapParts: { data: { part: { id: string } } }[], root: string): Promise<string[]> {
  const errors: string[] = [];
  const events = await store.readEvents();
  for (const m of verifyChain(events)) errors.push(`stored log: ${m}`);

  const cfg = loadConfig(root);
  const sources = (await store.readCatalog()).sources.map((s) => s.data);
  const R = replay(events, { units: cfg.units, policy: cfg.policy, trust: cfg.trust, registry: cfg.registry, sources });
  for (const m of R.errors) errors.push(`replay: ${m}`);

  const seen = new Set<string>();
  const stored = new Set((await store.readCatalog()).parts.map((p) => p.part_id));
  for (const sp of snapParts) {
    const id = sp.data.part.id;
    const f = await store.readPart(id);
    if (!f || !stored.has(id)) {
      errors.push(`${id}: part is in the snapshot but not in the db`);
      continue;
    }
    if (canonicalJson(f.data) !== canonicalJson(sp.data)) errors.push(`${id}: stored part differs from the snapshot`);
    for (const rec of f.data.records ?? []) {
      seen.add(rec.spec_id);
      const at = `${id}: ${rec.spec_id}`;
      const cur = currentVersion(R, rec.spec_id);
      if (!cur) {
        errors.push(`${at}: record has no create event in the log`);
        continue;
      }
      if (rec.version !== cur.version) errors.push(`${at}: stored version ${rec.version} differs from replayed version ${cur.version}`);
      const st = versionState(cur);
      if (rec.state !== st) errors.push(`${at}: stored state "${rec.state}" differs from replayed state "${st}"`);
      const dis = versionDisputed(cur);
      if ((rec.disputed ?? false) !== dis) errors.push(`${at}: stored disputed overlay ${rec.disputed ?? false} differs from replayed overlay ${dis}`);
      const { state: _s, disputed: _d, ...content } = rec as unknown as Record<string, unknown>;
      if (canonicalJson(content) !== canonicalJson(cur.content)) errors.push(`${at}: record content differs from replayed version ${cur.version}`);
    }
  }
  for (const specId of R.versions.keys()) if (!seen.has(specId)) errors.push(`${specId}: record is in the log but in no stored part`);
  return errors;
}

/** A MemnetMirrorTarget from config/memnet.json; the credential is read from its environment variable, never printed. */
function memnetTarget(): { target: MirrorTarget; close(): Promise<void> } {
  const c = loadMemnetConfig();
  const transport = new HttpGatewayTransport({
    host: c.gateway.host,
    port: c.gateway.port,
    path: c.gateway.path,
    credential: credentialFromEnv(c.gateway.credential_env),
    timeoutMs: c.gateway.timeout_ms,
  });
  const client = new MemnetClient({ transport, ttlMinutes: c.session_ttl_minutes, pageSize: c.read_page_size });
  return { target: new MemnetMirrorTarget(client), close: () => transport.close() };
}

async function reload(io: RebuildIo, dbFile: string, mode: { part: string } | { hot: true }): Promise<number> {
  if (!nonEmptyFile(dbFile)) {
    io.err(`rebuild refused: ${dbFile} does not exist or is empty; build it first (--from-snapshot)`);
    return 1;
  }
  let made: { target: MirrorTarget; close(): Promise<void> } | undefined;
  let target = io.target;
  if (!target) {
    try {
      made = memnetTarget();
      target = made.target;
    } catch (e) {
      io.err(`rebuild refused: ${message(e)}`);
      return 1;
    }
  }
  let store: SqliteStore | undefined;
  try {
    store = SqliteStore.open(dbFile);
    // Mirror bookkeeping only: no audit write may happen through this store.
    store.setWritable(false, 'rebuild: reloading mirrors only');
    const mirror = new Mirror(store, target);
    const ids = 'part' in mode ? [mode.part] : await store.hot();
    const failed: string[] = [];
    for (const id of ids) {
      const r = await mirror.ensureLoaded(id);
      if (r.ok) io.out(`${id}: ${r.loaded ? 'reloaded' : 'already held'} at rev ${r.rev} in ${r.session_id}`);
      else {
        failed.push(id);
        io.err(`${id}: ${r.error}`);
      }
    }
    if ('hot' in mode) {
      if (failed.length === 0) {
        const c = await mirror.catchUp();
        for (const f of c.failed) io.err(`${f.part_id}: ${f.error}`);
        if (c.failed.length) return 1;
        io.out(`${ids.length} hot part(s) held; mirrored_seq ${c.mirrored_seq}`);
      }
    }
    return failed.length ? 1 : 0;
  } catch (e) {
    io.err(`rebuild failed: ${message(e)}`);
    return 1;
  } finally {
    store?.close();
    await made?.close().catch(() => undefined);
  }
}

export async function rebuildCli(argv: string[], io: RebuildIo = consoleIo): Promise<number> {
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        db: { type: 'string' }, part: { type: 'string' }, hot: { type: 'boolean' },
        'from-snapshot': { type: 'string' }, help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch (e) {
    io.err(`rebuild: ${message(e)}\n${USAGE}`);
    return 2;
  }
  if (a.help) {
    io.out(USAGE);
    return 0;
  }
  const usage = (m: string) => {
    io.err(`rebuild: ${m}\n${USAGE}`);
    return 2;
  };
  if (!a.db) return usage('--db <file> is required');
  const modes = [a.part !== undefined, Boolean(a.hot), a['from-snapshot'] !== undefined].filter(Boolean).length;
  if (modes !== 1) return usage('give exactly one of --part <id>, --hot or --from-snapshot <dir>');
  if (a.part !== undefined && !a.part.trim()) return usage('--part needs a part id');
  if (a['from-snapshot'] !== undefined && !a['from-snapshot'].trim()) return usage('--from-snapshot needs a directory');
  const dbFile = path.resolve(a.db);

  if (a['from-snapshot'] !== undefined) {
    let r: RebuildResult;
    try {
      r = await rebuildFromSnapshot(a['from-snapshot'], dbFile);
    } catch (e) {
      io.err(`rebuild failed: ${message(e)}`);
      return 1;
    }
    if (r.errors.length) {
      io.err(`rebuild from ${a['from-snapshot']} failed (${r.errors.length} problem(s)):`);
      for (const m of r.errors) io.err(`  ${m}`);
      return 1;
    }
    io.out(`rebuilt ${dbFile}: ${r.parts} part(s), ${r.events} event(s); the log chains and replays to the stored records`);
    return 0;
  }
  return reload(io, dbFile, a.part !== undefined ? { part: a.part } : { hot: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await rebuildCli(process.argv.slice(2)));
