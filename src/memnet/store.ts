import { ZERO_HASH } from '../core/canonical.js';
import { eventHash } from '../core/history.js';
import type { LoadedFile, StoreData } from '../core/store.js';
import {
  headOf, indexEntry, partOfEvent,
  type PartIndexEntry, type StoreAppendResult, type StoreCatalog, type StoreHead, type StoreHealth, type StorePort, type StoreWrite,
} from '../core/store-port.js';
import type { HistoryEvent, PartFile, SpecRecord, Source } from '../core/types.js';
import { PART_ID_PATTERN } from '../service/session-map.js';
import { MemnetError, type MemnetClient, type Row } from './client.js';
import { b64, create, matchSet, unb64, type Props, type Scalar } from './gql.js';

/**
 * MemnetStore: StorePort on MemNet (issue #17, docs/BACKEND-MEMNET.md section 4).
 *
 * One session per part and one catalog session. A part session holds `PART` (the part file without its records, as
 * base64), one `REC` per record version (flat fields for queries plus the full record as base64; the current ones
 * have current 'yes'), one `EVT` per audit event of the part (flat fields plus the full signed event as base64) and
 * one `HEAD`. No edges. The catalog session holds a `PART` index row per part, a `SRC` row per source, the `EVT` rows
 * that belong to no part session (add_source, attest_source, or an event for a part the store does not hold), and the
 * global `HEAD`.
 *
 * Writes. One write at a time in this process. A write is checked (head, chain, file paths) and, when it has a
 * `verify`, verified on the data it would store, before anything is sent. Then: open sessions for new parts; one
 * durable batch to the catalog, guarded by the global HEAD (the commit point: of two writers planned on one head, the
 * guard lets exactly one through, across processes too); then one durable batch per part session touched, each
 * guarded by its own HEAD. MemNet has no transaction across sessions, so a part batch that fails after the catalog
 * batch leaves that part behind the catalog: the store reports it, stops taking writes, and the part must be rebuilt
 * from the journal (#19). The journal is written before the store, so nothing acknowledged is lost.
 *
 * Session ids live in the session map (#16); a part that is in the catalog but has no session in the map is a miss
 * (MemnetError session_not_found). Rebuilding on a miss is #19.
 */

export interface SessionRegistry {
  get(partId: string): { session_id: string; last_seq: number } | undefined;
  set(partId: string, sessionId: string, lastSeq: number): Promise<unknown>;
  getCatalog(): { session_id: string; last_seq: number } | undefined;
  setCatalog(sessionId: string, lastSeq: number): Promise<unknown>;
}

export const PART_SESSION_MAP = [
  'SCHEMA PART ; fields=ord part_id file part_b64',
  'SCHEMA REC ; fields=rid spec_id version state disputed param_id grade typ_si min_si max_si unit_si sha256 pdf_page current rev idx rec_b64',
  'SCHEMA EVT ; fields=seq type ts key_id hash prev_hash ev_b64',
  'SCHEMA HEAD ; fields=part_id n_events last_seq last_hash n_writes n_current',
];

export const CATALOG_SESSION_MAP = [
  'SCHEMA PART ; fields=ord part_id file manufacturer family category coverage entry_b64',
  'SCHEMA SRC ; fields=ord document_id file sha256 revision page_count src_b64',
  'SCHEMA EVT ; fields=seq part_id type ts key_id hash prev_hash ev_b64',
  'SCHEMA HEAD ; fields=kind n_events last_seq last_hash n_writes n_parts n_sources checked_at',
];

/** Why writes are refused when MemNet runs without persistence (then `mutate --durable` is refused). */
export const PERSIST_OFF_REASON = 'MemNet refused a durable write (durable_unavailable): run the MemNet server with MEMNET_PERSIST=full, MEMNET_SAVE_ON_EXPIRE=1 and MEMNET_RELOAD_EXPIRED=1; writes are refused until then';

const REC_RID_STRIDE = 100_000;
const DATA_FILE = /^data\/(parts|sources)\/[A-Za-z0-9._/-]+\.json$/;

const sameHead = (a: StoreHead, b: StoreHead) => a.last_seq === b.last_seq && a.last_hash === b.last_hash;
const yesNo = (b: boolean | undefined) => (b ? 'yes' : 'no');
const num = (v: Scalar | undefined): number => (typeof v === 'number' ? v : Number(v));

function chainErrors(from: StoreHead, events: HistoryEvent[]): string[] {
  const errors: string[] = [];
  let prev = from;
  for (const e of events) {
    if (e.seq !== prev.last_seq + 1) errors.push(`event #${e.seq}: expected seq ${prev.last_seq + 1}`);
    if (e.prev_hash !== prev.last_hash) errors.push(`event #${e.seq}: prev_hash does not continue the log`);
    if (eventHash(e) !== e.hash) errors.push(`event #${e.seq}: hash does not match its content`);
    prev = { last_seq: e.seq, last_hash: e.hash };
  }
  return errors;
}

const fileErrors = (files: LoadedFile<unknown>[], kind: 'parts' | 'sources') =>
  files.filter((f) => !DATA_FILE.test(f.file) || f.file.split('/').includes('..') || !f.file.startsWith(`data/${kind}/`))
    .map((f) => `${f.file}: not a path under data/${kind}/ ending in .json`);

/** The part file without its records: `records` stays in place (empty) so its key order reads back unchanged. */
function partHeader(f: LoadedFile<PartFile>) {
  return { file: f.file, data: { ...f.data, records: [] } };
}

function siOf(r: SpecRecord, k: 'min' | 'typ' | 'max'): number | null {
  const v = r.values?.[k] as { si_value?: number } | null | undefined;
  return typeof v?.si_value === 'number' ? v.si_value : null;
}

function recProps(r: SpecRecord, rid: number, rev: number, idx: number): Props {
  const v = r.values ?? ({} as SpecRecord['values']);
  const anyQ = (v.typ ?? v.min ?? v.max) as { si_unit?: string } | null | undefined;
  return {
    rid, spec_id: r.spec_id, version: r.version, state: r.state, disputed: yesNo(r.disputed), param_id: r.parameter?.id ?? '',
    grade: r.grade ?? 'all', typ_si: siOf(r, 'typ'), min_si: siOf(r, 'min'), max_si: siOf(r, 'max'), unit_si: anyQ?.si_unit ?? '',
    sha256: r.citation?.sha256 ?? '', pdf_page: typeof r.citation?.pdf_page === 'number' ? r.citation.pdf_page : null,
    current: 'yes', rev, idx, rec_b64: b64(r),
  };
}

function evtProps(e: HistoryEvent, partId?: string): Props {
  return {
    seq: e.seq, ...(partId === undefined ? {} : { part_id: partId }), type: e.type, ts: e.ts, key_id: e.key_id ?? '',
    hash: e.hash, prev_hash: e.prev_hash, ev_b64: b64(e),
  };
}

function entryProps(f: LoadedFile<PartFile>, ord: number): Props {
  const e = indexEntry(f);
  return { ord, part_id: e.part_id, file: e.file, manufacturer: e.manufacturer_slug, family: e.family, category: e.category, coverage: e.coverage, entry_b64: b64(e) };
}

function srcProps(s: LoadedFile<Source>, ord: number): Props {
  return {
    ord, document_id: s.data.document_id, file: s.file, sha256: s.data.sha256, revision: s.data.revision ?? '',
    page_count: typeof s.data.page_count === 'number' ? s.data.page_count : null, src_b64: b64(s),
  };
}

interface CatalogHead extends StoreHead { n_events: number; n_writes: number; n_parts: number; n_sources: number }
interface PartHead extends StoreHead { n_events: number; n_writes: number; n_current: number }

/**
 * The batch that creates a new part session's rows: PART, one REC per record, one EVT per event and the HEAD, whose
 * n_writes is `rev` (1 for a new part; the part's rev when a mirror reloads it, #19).
 */
export function partSessionBatch(f: LoadedFile<PartFile>, events: HistoryEvent[], rev = 1): string[] {
  const id = f.data.part.id;
  const out = [create('PART', { ord: 1, part_id: id, file: f.file, part_b64: b64(partHeader(f)) })];
  f.data.records.forEach((r, i) => out.push(create('REC', recProps(r, REC_RID_STRIDE + i, 1, i))));
  for (const e of events) out.push(create('EVT', evtProps(e)));
  const h = headOf(events);
  out.push(create('HEAD', { part_id: id, n_events: events.length, last_seq: h.last_seq, last_hash: h.last_hash, n_writes: rev, n_current: f.data.records.length }));
  return out;
}

/** The HEAD row of a part session. */
async function partHeadOf(client: MemnetClient, sid: string, partId: string): Promise<PartHead> {
  const rows = await client.gqlRead(sid, { label: 'HEAD', match: { part_id: partId }, orderBy: 'n_writes', fields: ['n_events', 'last_seq', 'last_hash', 'n_current'], limit: 2 });
  if (rows.length !== 1) throw new MemnetError('bad_reply', `the session of ${partId} has ${rows.length} HEAD rows, expected 1`);
  const r = rows[0];
  return { last_seq: num(r.last_seq), last_hash: String(r.last_hash), n_events: num(r.n_events), n_writes: num(r.n_writes), n_current: num(r.n_current) };
}

/** The part file from its session: the header (PART) with the current records (REC, current 'yes') in order. */
async function loadPartFile(client: MemnetClient, sid: string, partId: string): Promise<LoadedFile<PartFile>> {
  const rows = await client.gqlRead(sid, { label: 'PART', match: { part_id: partId }, orderBy: 'ord', fields: ['part_b64'], limit: 2 });
  if (rows.length !== 1) throw new MemnetError('bad_reply', `the session of ${partId} has ${rows.length} PART rows, expected 1`);
  const header = unb64<LoadedFile<PartFile>>(rows[0].part_b64);
  const recs = await client.readAll(sid, { label: 'REC', match: { current: 'yes' }, orderBy: 'rid', fields: ['rec_b64'] });
  header.data.records = recs.map((r) => unb64<SpecRecord>(r.rec_b64));
  return header;
}

/** A part session read back: the part file and its rev (the HEAD's n_writes). */
export async function readPartSession(client: MemnetClient, sid: string, partId: string): Promise<{ part: LoadedFile<PartFile>; rev: number }> {
  const part = await loadPartFile(client, sid, partId);
  const h = await partHeadOf(client, sid, partId);
  return { part, rev: h.n_writes };
}

/** Apply a write to data in memory: what the store would hold after it. */
function applyInMemory(d: StoreData, w: StoreWrite): StoreData {
  const parts = new Map(d.parts.map((p) => [p.file, p]));
  for (const p of w.parts ?? []) parts.set(p.file, p);
  const sources = new Map(d.sources.map((s) => [s.file, s]));
  for (const s of w.sources ?? []) sources.set(s.file, s);
  const byFile = <T>(m: Map<string, LoadedFile<T>>) => [...m.values()].sort((a, b) => a.file.localeCompare(b.file));
  return { parts: byFile(parts), sources: byFile(sources), events: [...d.events, ...w.events], loadErrors: [...d.loadErrors] };
}

export class MemnetStore implements StorePort {
  readonly kind = 'memnet';
  private queue: Promise<unknown> = Promise.resolve();
  /** parts whose session fell behind the catalog in a failed write; writes are refused until they are rebuilt */
  private readonly behind = new Map<string, string>();

  constructor(readonly client: MemnetClient, readonly sessions: SessionRegistry) {}

  private catalogSid(): string {
    const c = this.sessions.getCatalog();
    if (!c) throw new MemnetError('session_not_found', 'the MemNet store has no catalog session yet: load the data first');
    return c.session_id;
  }

  /** One write or load at a time, in call order. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  // ---------- reads ----------

  private async catalogHead(sid = this.catalogSid()): Promise<CatalogHead> {
    const rows = await this.client.gqlRead(sid, { label: 'HEAD', match: { kind: 'catalog' }, orderBy: 'n_writes', fields: ['n_events', 'last_seq', 'last_hash', 'n_parts', 'n_sources'], limit: 2 });
    if (rows.length !== 1) throw new MemnetError('bad_reply', `the catalog session has ${rows.length} HEAD rows, expected 1`);
    const r = rows[0];
    return { last_seq: num(r.last_seq), last_hash: String(r.last_hash), n_events: num(r.n_events), n_writes: num(r.n_writes), n_parts: num(r.n_parts), n_sources: num(r.n_sources) };
  }

  private partHead(sid: string, partId: string): Promise<PartHead> {
    return partHeadOf(this.client, sid, partId);
  }

  private async catalogRows(): Promise<{ parts: Row[]; sources: Row[] }> {
    const sid = this.catalogSid();
    const parts = await this.client.readAll(sid, { label: 'PART', orderBy: 'ord', fields: ['part_id', 'file', 'entry_b64'] });
    const sources = await this.client.readAll(sid, { label: 'SRC', orderBy: 'ord', fields: ['document_id', 'file', 'src_b64'] });
    return { parts, sources };
  }

  async readCatalog(): Promise<StoreCatalog> {
    const { parts, sources } = await this.catalogRows();
    return {
      parts: parts.map((r) => unb64<PartIndexEntry>(r.entry_b64)).sort((a, b) => a.file.localeCompare(b.file)),
      sources: sources.map((r) => unb64<LoadedFile<Source>>(r.src_b64)).sort((a, b) => a.file.localeCompare(b.file)),
    };
  }

  /** The session of a part the catalog lists; throws session_not_found when the map has none (a miss, #19). */
  private partSid(partId: string): string {
    const e = this.sessions.get(partId);
    if (!e) throw new MemnetError('session_not_found', `part ${partId} is in the catalog but has no MemNet session in the session map; it must be rebuilt`);
    return e.session_id;
  }

  private async partInCatalog(partId: string): Promise<boolean> {
    if (!PART_ID_PATTERN.test(partId)) return false;
    const rows = await this.client.gqlRead(this.catalogSid(), { label: 'PART', match: { part_id: partId }, orderBy: 'ord', fields: ['part_id'], limit: 1 });
    return rows.length > 0;
  }

  async readPart(partId: string): Promise<LoadedFile<PartFile> | undefined> {
    if (!(await this.partInCatalog(partId))) return undefined;
    return this.loadPart(this.partSid(partId), partId);
  }

  private loadPart(sid: string, partId: string): Promise<LoadedFile<PartFile>> {
    return loadPartFile(this.client, sid, partId);
  }

  async readEvents(partId?: string): Promise<HistoryEvent[]> {
    const csid = this.catalogSid();
    const decode = (rows: Row[]) => rows.map((r) => unb64<HistoryEvent>(r.ev_b64));
    if (partId !== undefined) {
      const orphans = PART_ID_PATTERN.test(partId) ? decode(await this.client.readAll(csid, { label: 'EVT', match: { part_id: partId }, orderBy: 'seq', fields: ['ev_b64'] })) : [];
      const own = (await this.partInCatalog(partId)) ? decode(await this.client.readAll(this.partSid(partId), { label: 'EVT', orderBy: 'seq', fields: ['ev_b64'] })) : [];
      return [...orphans, ...own].sort((a, b) => a.seq - b.seq);
    }
    const all = decode(await this.client.readAll(csid, { label: 'EVT', orderBy: 'seq', fields: ['ev_b64'] }));
    for (const r of (await this.catalogRows()).parts) {
      all.push(...decode(await this.client.readAll(this.partSid(String(r.part_id)), { label: 'EVT', orderBy: 'seq', fields: ['ev_b64'] })));
    }
    return all.sort((a, b) => a.seq - b.seq);
  }

  async head(partId?: string): Promise<StoreHead> {
    if (partId !== undefined) return headOf(await this.readEvents(partId));
    const h = await this.catalogHead();
    return { last_seq: h.last_seq, last_hash: h.last_hash };
  }

  async snapshot(): Promise<StoreData> {
    const loadErrors: StoreData['loadErrors'] = [];
    const { parts: partRows, sources: srcRows } = await this.catalogRows();
    const parts: LoadedFile<PartFile>[] = [];
    for (const r of partRows) {
      try {
        parts.push(await this.loadPart(this.partSid(String(r.part_id)), String(r.part_id)));
      } catch (e) {
        if (e instanceof MemnetError && e.code !== 'bad_reply') throw e;
        loadErrors.push({ file: String(r.file), message: `could not read the part from MemNet: ${(e as Error).message}` });
      }
    }
    const sources: LoadedFile<Source>[] = [];
    for (const r of srcRows) {
      try {
        sources.push(unb64<LoadedFile<Source>>(r.src_b64));
      } catch (e) {
        loadErrors.push({ file: String(r.file), message: `could not decode the source: ${(e as Error).message}` });
      }
    }
    const byFile = <T>(a: LoadedFile<T>, b: LoadedFile<T>) => a.file.localeCompare(b.file);
    return { parts: parts.sort(byFile), sources: sources.sort(byFile), events: await this.readEvents(), loadErrors };
  }

  // ---------- health ----------

  /**
   * Readable when the catalog answers. Writable when, in addition, no part session is behind the catalog and MemNet
   * acknowledges a durable no-op on the catalog HEAD (it sets only `checked_at`), which it refuses when it runs without
   * persistence.
   */
  async health(): Promise<StoreHealth> {
    let sid: string;
    let h: CatalogHead;
    try {
      sid = this.catalogSid();
      h = await this.catalogHead(sid);
    } catch (e) {
      return { readable: false, writable: false, reason: `the MemNet catalog cannot be read: ${(e as Error).message}`, head: { last_seq: 0, last_hash: ZERO_HASH }, detail: {} };
    }
    const head = { last_seq: h.last_seq, last_hash: h.last_hash };
    const detail = { parts: h.n_parts, sources: h.n_sources, events: h.n_events };
    const behind = this.behindReason();
    if (behind) return { readable: true, writable: false, reason: behind, head, detail };
    try {
      await this.client.mutate(sid, [matchSet('HEAD', { kind: 'catalog' }, { checked_at: new Date().toISOString() })]);
    } catch (e) {
      const reason = e instanceof MemnetError && e.code === 'durable_unavailable' ? PERSIST_OFF_REASON : `MemNet did not acknowledge a durable write: ${(e as Error).message}`;
      return { readable: true, writable: false, reason, head, detail };
    }
    return { readable: true, writable: true, head, detail };
  }

  private behindReason(): string | undefined {
    if (!this.behind.size) return undefined;
    return `the MemNet session of ${[...this.behind.keys()].sort().join(', ')} is behind the catalog after a failed write; rebuild it from the journal before writing again`;
  }

  // ---------- statements ----------

  /** The batch for an existing part session, guarded by its HEAD as read. */
  private partBatch(partId: string, h: PartHead, f: LoadedFile<PartFile> | undefined, events: HistoryEvent[]): string[] {
    const rev = h.n_writes + 1;
    const last = events.length ? headOf(events) : h;
    const nCurrent = f ? f.data.records.length : h.n_current;
    const out = [matchSet('HEAD', { part_id: partId, n_writes: h.n_writes, last_seq: h.last_seq },
      { n_writes: rev, n_events: h.n_events + events.length, last_seq: last.last_seq, last_hash: last.last_hash, n_current: nCurrent })];
    if (f) {
      // before the CREATEs: a MATCH never sees nodes created in its own batch, and must not need to
      if (h.n_current > 0) out.push(matchSet('REC', { current: 'yes' }, { current: 'no' }));
      f.data.records.forEach((r, i) => out.push(create('REC', recProps(r, rev * REC_RID_STRIDE + i, rev, i))));
      out.push(matchSet('PART', { part_id: partId }, { file: f.file, part_b64: b64(partHeader(f)) }));
    }
    for (const e of events) out.push(create('EVT', evtProps(e)));
    return out;
  }

  // ---------- load ----------

  /**
   * Load a whole data set (a git snapshot) into new sessions: one catalog session and one session per part, each in
   * one durable batch, then record them in the session map. For a first load and for tests; rebuilding one part
   * after a miss is #19.
   */
  importData(data: StoreData): Promise<void> {
    return this.serial(async () => {
      if (data.loadErrors.length) throw new Error(`refusing to load data with read errors: ${data.loadErrors.map((e) => `${e.file}: ${e.message}`).join('; ')}`);
      const broken = chainErrors({ last_seq: 0, last_hash: ZERO_HASH }, data.events);
      if (broken.length) throw new Error(`refusing to load a broken audit log: ${broken.join('; ')}`);
      const bad = [...fileErrors(data.parts, 'parts'), ...fileErrors(data.sources, 'sources')];
      const ids = data.parts.map((p) => p.data.part.id);
      for (const id of ids) if (!PART_ID_PATTERN.test(id)) bad.push(`part id ${JSON.stringify(id)} is not manufacturer.family`);
      if (new Set(ids).size !== ids.length) bad.push('two part files have the same part id');
      if (bad.length) throw new Error(`refusing to load: ${bad.join('; ')}`);

      const parts = [...data.parts].sort((a, b) => a.file.localeCompare(b.file));
      const sources = [...data.sources].sort((a, b) => a.file.localeCompare(b.file));
      const held = new Set(ids);
      const byPart = new Map<string, HistoryEvent[]>();
      const catalogEvents: HistoryEvent[] = [];
      for (const e of data.events) {
        const pid = partOfEvent(e);
        if (pid !== undefined && held.has(pid)) byPart.set(pid, [...(byPart.get(pid) ?? []), e]);
        else catalogEvents.push(e);
      }
      const opened: [string, string, number][] = [];
      for (const f of parts) {
        const sid = await this.client.openSession(PART_SESSION_MAP);
        const evs = byPart.get(f.data.part.id) ?? [];
        await this.client.mutate(sid, partSessionBatch(f, evs));
        opened.push([f.data.part.id, sid, headOf(evs).last_seq]);
      }
      const csid = await this.client.openSession(CATALOG_SESSION_MAP);
      const head = headOf(data.events);
      await this.client.mutate(csid, [
        ...parts.map((f, i) => create('PART', entryProps(f, i + 1))),
        ...sources.map((s, i) => create('SRC', srcProps(s, i + 1))),
        ...catalogEvents.map((e) => create('EVT', evtProps(e, partOfEvent(e) ?? ''))),
        create('HEAD', { kind: 'catalog', n_events: data.events.length, last_seq: head.last_seq, last_hash: head.last_hash, n_writes: 1, n_parts: parts.length, n_sources: sources.length, checked_at: '' }),
      ]);
      for (const [pid, sid, seq] of opened) await this.sessions.set(pid, sid, seq);
      await this.sessions.setCatalog(csid, head.last_seq);
      this.behind.clear();
    });
  }

  // ---------- append ----------

  append(w: StoreWrite): Promise<StoreAppendResult> {
    return this.serial(() => this.appendNow(w)).catch((e) => ({ ok: false as const, errors: [`MemNet write failed: ${(e as Error).message}`] }));
  }

  private async appendNow(w: StoreWrite): Promise<StoreAppendResult> {
    const behind = this.behindReason();
    if (behind) return { ok: false, errors: [behind] };
    const parts = w.parts ?? [];
    const sources = w.sources ?? [];
    const bad = [...fileErrors(parts, 'parts'), ...fileErrors(sources, 'sources')];
    const ids = parts.map((p) => p.data?.part?.id);
    for (const id of ids) if (typeof id !== 'string' || !PART_ID_PATTERN.test(id)) bad.push(`part id ${JSON.stringify(id)} is not manufacturer.family`);
    if (new Set(ids).size !== ids.length) bad.push('the write puts two files for one part');
    if (new Set(sources.map((s) => s.file)).size !== sources.length) bad.push('the write puts one source file twice');
    if (bad.length) return { ok: false, errors: bad };

    const csid = this.catalogSid();
    const ch = await this.catalogHead(csid);
    const current = { last_seq: ch.last_seq, last_hash: ch.last_hash };
    const stale = () => ({ ok: false as const, errors: [`the store changed since this write was planned (planned on audit #${w.expected.last_seq}, the log is at #${current.last_seq}); read again and retry`] });
    if (!sameHead(current, w.expected)) return stale();
    const broken = chainErrors(current, w.events);
    if (broken.length) return { ok: false, errors: broken };

    const cat = await this.catalogRows();
    const partRow = new Map(cat.parts.map((r) => [String(r.part_id), r]));
    const fileOwner = new Map(cat.parts.map((r) => [String(r.file), String(r.part_id)]));
    for (const f of parts) {
      const owner = fileOwner.get(f.file);
      if (owner !== undefined && owner !== f.data.part.id) return { ok: false, errors: [`${f.file} holds part ${owner}, not ${f.data.part.id}`] };
    }
    const srcRow = new Set(cat.sources.map((r) => String(r.file)));

    if (w.verify) {
      const errors = w.verify(applyInMemory(await this.snapshot(), w));
      if (errors.length) return { ok: false, errors };
    }

    // where each event goes: its part's session when the store holds that part after this write, else the catalog
    const held = new Set([...partRow.keys(), ...ids]);
    const byPart = new Map<string, HistoryEvent[]>();
    const catalogEvents: HistoryEvent[] = [];
    for (const e of w.events) {
      const pid = partOfEvent(e);
      if (pid !== undefined && held.has(pid)) byPart.set(pid, [...(byPart.get(pid) ?? []), e]);
      else catalogEvents.push(e);
    }
    const fileOf = new Map(parts.map((f) => [f.data.part.id, f]));
    const touched = [...new Set([...fileOf.keys(), ...byPart.keys()])].sort();

    // plan every part batch before anything is sent, so a missing session refuses the write with nothing changed
    const plans: { pid: string; sid: string; batch: string[]; lastSeq: number; isNew: boolean }[] = [];
    for (const pid of touched) {
      const evs = byPart.get(pid) ?? [];
      if (!partRow.has(pid)) {
        plans.push({ pid, sid: '', batch: partSessionBatch(fileOf.get(pid)!, evs), lastSeq: headOf(evs).last_seq, isNew: true });
      } else {
        const sid = this.partSid(pid);
        const h = await this.partHead(sid, pid);
        plans.push({ pid, sid, batch: this.partBatch(pid, h, fileOf.get(pid), evs), lastSeq: evs.length ? headOf(evs).last_seq : h.last_seq, isNew: false });
      }
    }
    for (const p of plans) if (p.isNew) p.sid = await this.client.openSession(PART_SESSION_MAP);

    let nParts = ch.n_parts;
    let nSources = ch.n_sources;
    const newHead = w.events.length ? headOf(w.events) : current;
    const catalogBatch = [
      matchSet('HEAD', { kind: 'catalog', n_writes: ch.n_writes, last_seq: ch.last_seq, last_hash: ch.last_hash },
        { n_writes: ch.n_writes + 1, n_events: ch.n_events + w.events.length, last_seq: newHead.last_seq, last_hash: newHead.last_hash, n_parts: ch.n_parts + parts.filter((f) => !partRow.has(f.data.part.id)).length, n_sources: ch.n_sources + sources.filter((s) => !srcRow.has(s.file)).length }),
    ];
    for (const f of parts) {
      if (partRow.has(f.data.part.id)) {
        const { ord: _ord, part_id: _id, ...set } = entryProps(f, 0);
        catalogBatch.push(matchSet('PART', { part_id: f.data.part.id }, set));
      } else catalogBatch.push(create('PART', entryProps(f, ++nParts)));
    }
    for (const s of sources) {
      if (srcRow.has(s.file)) {
        const { ord: _ord, file: _file, ...set } = srcProps(s, 0);
        catalogBatch.push(matchSet('SRC', { file: s.file }, set));
      } else catalogBatch.push(create('SRC', srcProps(s, ++nSources)));
    }
    for (const e of catalogEvents) catalogBatch.push(create('EVT', evtProps(e, partOfEvent(e) ?? '')));

    // the commit point
    try {
      await this.client.mutate(csid, catalogBatch);
    } catch (e) {
      if (e instanceof MemnetError && e.code === 'durable_unavailable') return { ok: false, errors: [PERSIST_OFF_REASON] };
      const now = await this.catalogHead(csid).catch(() => undefined);
      if (now && !sameHead(now, w.expected)) {
        current.last_seq = now.last_seq;
        return stale();
      }
      return { ok: false, errors: [`MemNet refused the write; nothing was changed: ${(e as Error).message}`] };
    }

    const failed: string[] = [];
    for (const p of plans) {
      try {
        await this.client.mutate(p.sid, p.batch);
        await this.sessions.set(p.pid, p.sid, p.lastSeq);
      } catch (e) {
        this.behind.set(p.pid, (e as Error).message);
        failed.push(`part ${p.pid}: ${(e as Error).message}`);
      }
    }
    await this.sessions.setCatalog(csid, newHead.last_seq);
    if (failed.length) {
      return { ok: false, errors: [`the catalog took audit #${newHead.last_seq} but these part sessions did not; rebuild them from the journal before writing again: ${failed.join('; ')}`] };
    }
    return { ok: true, head: newHead, events: w.events };
  }
}
