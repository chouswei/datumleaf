import { assertSessionId } from '../service/session-map.js';
import { readQuery, type ReadQuery, type Scalar } from './gql.js';
import type { GatewayReply, MemnetTransport } from './transport.js';

/**
 * The MemNet client: the only code in Datumleaf that speaks to MemNet (docs/BACKEND-MEMNET.md section 3). It opens
 * sessions, sends write batches (`mutate --durable` unless a cache session asks otherwise) and runs bounded `gql_read`
 * queries (MemNet #346).
 *
 * The command lines and reply formats are in `COMMANDS` and `parse*` below and nowhere else. The ones the spike ran
 * (`mutate --session --stdin --durable`, `session limits`, the `MEMNET_SESSION=` line, `@STAT: rows|`) are measured;
 * the rest (opening a session with its map on stdin, the `gql_read` command and its JSON reply, and `mutate` without
 * `--durable`) are to be confirmed against the pinned MemNet before deploy. docs/MEMNET-CLIENT.md lists them.
 */

/** Error codes MemNet prints on a failed command, as the design and spike name them. */
export const MEMNET_ERROR_CODES = [
  'session_not_found', 'session_expired', 'snap_available', 'durable_unavailable', 'durable_failed', 'parse_error',
  'bad_ttl', 'row_cap', 'byte_cap', 'no_match',
] as const;
export type MemnetErrorCode = (typeof MEMNET_ERROR_CODES)[number] | 'memnet_error' | 'bad_reply';

export class MemnetError extends Error {
  constructor(readonly code: MemnetErrorCode, message: string, readonly detail?: string) {
    super(message);
  }
}

/** The CLI form of each command the client uses. */
export const COMMANDS = {
  /** map lines on stdin; MemNet mints the session id */
  open: (ttlMinutes: number) => ['session', 'open', '--map-stdin', '--ttl', String(ttlMinutes)],
  /**
   * one batch on stdin, one statement per line; --durable replies only once the batch is on disk. durable false leaves
   * --durable out: that form is for cache sessions only (the Mirror's, which SQLite can rebuild) and was not in the
   * spike's measured command set.
   */
  mutate: (sid: string, durable = true) => ['mutate', '--session', sid, '--stdin', ...(durable ? ['--durable'] : [])],
  /** one bounded read on stdin; JSON rows on stdout */
  gqlRead: (sid: string) => ['query', 'gql_read', '--session', sid, '--stdin', '--format', 'json'],
  limits: (sid: string) => ['session', 'limits', '--session', sid],
};

/** The error code in a failed command's output (the first known code), or memnet_error. */
export function errorCodeOf(text: string): MemnetErrorCode {
  let best: { at: number; code: MemnetErrorCode } | undefined;
  for (const code of MEMNET_ERROR_CODES) {
    const at = text.search(new RegExp(`\\b${code}\\b`));
    if (at >= 0 && (!best || at < best.at)) best = { at, code };
  }
  return best?.code ?? 'memnet_error';
}

function failure(what: string, r: GatewayReply): MemnetError {
  const text = `${r.stderr}\n${r.stdout}`.trim();
  const code = errorCodeOf(text);
  const first = text.split('\n').find((l) => l.trim()) ?? `exit ${r.exit}`;
  return new MemnetError(code, `MemNet ${what} failed (${code}): ${first.slice(0, 200)}`, text.slice(0, 2000));
}

export function parseSessionId(r: GatewayReply): string {
  const m = /MEMNET_SESSION=(mn_[0-9a-f]{8})\b/.exec(`${r.stderr}\n${r.stdout}`);
  if (!m) throw new MemnetError('bad_reply', 'MemNet opened a session but printed no MEMNET_SESSION= line');
  return m[1];
}

export type Row = Record<string, Scalar>;

/** gql_read rows: a JSON object with `rows` (or a bare array), each row an object; `n.` column prefixes are dropped. */
export function parseRows(stdout: string): Row[] {
  let o: any;
  try {
    o = JSON.parse(stdout);
  } catch {
    throw new MemnetError('bad_reply', 'MemNet gql_read did not print JSON');
  }
  const rows = Array.isArray(o) ? o : o?.rows;
  if (!Array.isArray(rows)) throw new MemnetError('bad_reply', 'MemNet gql_read printed JSON without rows');
  return rows.map((r: unknown) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new MemnetError('bad_reply', 'MemNet gql_read printed a row that is not an object');
    const out: Row = {};
    for (const [k, v] of Object.entries(r)) {
      if (v !== null && typeof v !== 'string' && typeof v !== 'number') throw new MemnetError('bad_reply', `MemNet gql_read printed a non-scalar value for ${k}`);
      out[k.replace(/^n\./, '')] = v as Scalar;
    }
    return out;
  });
}

export function parseRowCount(r: GatewayReply): number | undefined {
  const m = /@STAT: rows\|(\d+)/.exec(`${r.stdout}\n${r.stderr}`);
  return m ? Number(m[1]) : undefined;
}

export interface MemnetClientOptions {
  transport: MemnetTransport;
  /** session TTL in minutes, 1 to 1440; it slides on every access */
  ttlMinutes?: number;
  /** gql_read page size, 1 to 500 */
  pageSize?: number;
}

export class MemnetClient {
  readonly transport: MemnetTransport;
  readonly ttlMinutes: number;
  readonly pageSize: number;

  constructor(opts: MemnetClientOptions) {
    this.transport = opts.transport;
    this.ttlMinutes = opts.ttlMinutes ?? 1440;
    this.pageSize = opts.pageSize ?? 500;
    if (!Number.isInteger(this.ttlMinutes) || this.ttlMinutes < 1 || this.ttlMinutes > 1440) throw new Error('ttlMinutes must be 1 to 1440');
    if (!Number.isInteger(this.pageSize) || this.pageSize < 1 || this.pageSize > 500) throw new Error('pageSize must be 1 to 500');
  }

  /** Open a session with these SCHEMA map lines; returns the id MemNet minted. */
  async openSession(mapLines: string[]): Promise<string> {
    const r = await this.transport.call(COMMANDS.open(this.ttlMinutes), mapLines.join('\n') + '\n');
    if (r.exit !== 0) throw failure('session open', r);
    return parseSessionId(r);
  }

  /**
   * Send one batch, by default as `mutate --durable`: then it resolves only when MemNet acknowledged it on disk. A
   * refused batch (a guard that matched nothing, a parse error) writes nothing; `durable_failed` means it may be in RAM
   * but is not on disk, and is an error like any other.
   *
   * `{ durable: false }` sends plain `mutate` (acknowledged in RAM; works with MemNet persistence off). It is for cache
   * sessions only, whose content SQLite can rebuild at any time (the Mirror), never for MemnetStore's own writes. This
   * form was not in the spike's measured command set.
   */
  async mutate(sessionId: string, statements: string[], opts: { durable?: boolean } = {}): Promise<void> {
    assertSessionId(sessionId);
    if (!statements.length) return;
    if (statements.some((s) => /[\r\n]/.test(s))) throw new MemnetError('parse_error', 'a statement holds a line break');
    const durable = opts.durable ?? true;
    const r = await this.transport.call(COMMANDS.mutate(sessionId, durable), statements.join('\n') + '\n');
    if (r.exit !== 0 || /\bdurable_failed\b/.test(r.stderr)) throw failure(durable ? 'mutate --durable' : 'mutate', r);
  }

  /** One bounded gql_read (at most 500 rows). */
  async gqlRead(sessionId: string, q: ReadQuery): Promise<Row[]> {
    assertSessionId(sessionId);
    const r = await this.transport.call(COMMANDS.gqlRead(sessionId), readQuery(q) + '\n');
    if (r.exit !== 0) throw failure('gql_read', r);
    return parseRows(r.stdout);
  }

  /** Every row of a query, in pages of `pageSize` keyed on the whole-number `orderBy` property. */
  async readAll(sessionId: string, q: Omit<ReadQuery, 'limit' | 'after'>): Promise<Row[]> {
    const out: Row[] = [];
    let after: number | undefined;
    for (;;) {
      const page = await this.gqlRead(sessionId, { ...q, after, limit: this.pageSize });
      out.push(...page);
      if (page.length < this.pageSize) return out;
      const last = page[page.length - 1][q.orderBy];
      if (typeof last !== 'number' || (after !== undefined && last <= after)) throw new MemnetError('bad_reply', `gql_read paging on ${q.orderBy} did not advance`);
      after = last;
    }
  }

  /** The session's row count (`session limits`); throws session_not_found or session_expired for a missing session. */
  async rowCount(sessionId: string): Promise<number | undefined> {
    assertSessionId(sessionId);
    const r = await this.transport.call(COMMANDS.limits(sessionId));
    if (r.exit !== 0) throw failure('session limits', r);
    return parseRowCount(r);
  }

  close(): Promise<void> {
    return this.transport.close();
  }
}
