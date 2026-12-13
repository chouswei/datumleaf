import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadStore, validateStore, verifyChain, verifyIdentity } from '../src/core/index.js';
import { keyIdFor, signerFor } from './fixtures/keys.js';
import { citation } from './fixtures/factory.js';
import { REC0, auditLines, bob, carol, checkArgs, commitCount, connect, dave, dirty, erin, ids, makeStore, setTrust, sh } from './fixtures/store.js';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

let dir: string;
let s: Awaited<ReturnType<typeof connect>>;
beforeEach(async () => {
  dir = makeStore();
  setTrust(dir, { maintainers: ['erin'] });
  s = await connect(dir);
});
afterEach(() => s.close());

const resolve = (who = erin, over: Record<string, any> = {}) =>
  s.call('resolve_dispute', { spec_id: REC0.spec_id, ref: 0, resolution: 'dispute_rejected', reason: 'Fake datasheet re-read; the stored value stands.', ...ids(who), ...over });
const dispute = (who = dave) => s.call('dispute', { target: { spec_id: REC0.spec_id }, reason: 'wrong_value', evidence: citation(), ...ids(who) });
const dissent = (who = bob) => s.call('check_record', checkArgs(who, { mode: 'mismatch', note: 'I read 2.9 ppm' }));
const events = () => readFileSync(path.join(dir, 'data/history/audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const errorsOf = () => validateStore(loadStore(dir), { skipSysml: true }).filter((i) => i.severity === 'error');

describe('resolve_dispute', () => {
  it('signs the resolve event with the maintainer key, like every other write', async () => {
    const d = await dispute();
    const r = await resolve(erin, { ref: d.audit_id });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const ev = events().at(-1);
    expect(ev.type).toBe('resolve');
    expect(ev.key_id).toBe(keyIdFor('erin'));
    expect(ev.signature).toBeDefined();
    expect(ev.principal.credential).toBe('key:' + signerFor('erin').key_id);
    expect(verifyIdentity(ev, loadStore(dir).registry).kind).toBe('signed');
    expect(errorsOf()).toEqual([]);
  });

  it('replay and validation reject an unsigned resolve appended after the cutoff', async () => {
    const d = await dispute();
    const r = await resolve(erin, { ref: d.audit_id });
    expect(r.ok).toBe(true);
    const f = path.join(dir, 'data/history/audit.jsonl');
    const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const last = lines.at(-1);
    const { hash: _h, signature: _s, key_id: _k, ...rest } = last;
    const { eventHash } = await import('../src/core/history.js');
    const forged: any = { ...rest, seq: last.seq + 1, prev_hash: last.hash };
    forged.hash = eventHash(forged);
    writeFileSync(f, readFileSync(f, 'utf8').replace(/\n?$/, '\n') + JSON.stringify(forged) + '\n');
    expect(errorsOf().map((e: any) => e.message ?? JSON.stringify(e)).join(' | ')).toMatch(/unsigned event after the legacy cutoff|unsigned/);
    expect(loadStore(dir).events.length).toBeGreaterThan(0);
  });

  it('is registered as a write tool (17 tools)', async () => {
    expect((await s.client.listTools()).tools).toHaveLength(17);
  });

  it('refuses a non-maintainer and writes nothing', async () => {
    const d = await dispute();
    const before = { lines: auditLines(dir), commits: commitCount(dir) };
    const r = await resolve(carol, { ref: d.audit_id });
    expect(r).toMatchObject({ ok: false, effect: 'rejected', error_code: 'not_maintainer' });
    expect({ lines: auditLines(dir), commits: commitCount(dir), dirty: dirty(dir) }).toEqual({ ...before, dirty: '' });
  });

  it('clears a dispute overlay, keeps the checked state and records operator, reason and ref', async () => {
    await s.call('check_record', checkArgs(carol));
    const d = await dispute();
    expect(d).toMatchObject({ state_after: 'checked', disputed: true });
    const commits = commitCount(dir);
    const r = await resolve(erin, { ref: d.audit_id, resolution: 'dispute_upheld_value_corrected', reason: 'Value corrected in a later edit.' });
    expect(r).toMatchObject({ ok: true, effect: 'applied', state_after: 'checked', state_before: 'checked', disputed: false, overlay_lifted: true, remaining_open: [] });
    const ev = events().at(-1);
    expect(ev).toMatchObject({ type: 'resolve', principal: { operator_id: 'erin' }, payload: { spec_id: REC0.spec_id, ref: d.audit_id, outcome: 'dispute_upheld_value_corrected', reason: 'Value corrected in a later edit.', ref_kind: 'dispute' } });
    expect(ev.seq).toBe(r.audit_id);
    expect(commitCount(dir)).toBe(commits + 1);
    expect(sh(dir, 'log', '-1', '--format=%an|%s').trim()).toMatch(/^erin\|resolve_dispute: /);
    expect(verifyChain(events())).toEqual([]);
    expect((await s.call('get_specs', { part: 'EX1000', min_state: 'checked' })).results[0].records[0]).toMatchObject({ state: 'checked', disputed: false });
    expect(errorsOf()).toEqual([]);
    expect(dirty(dir)).toBe('');
  });

  it('clears a dissenting check overlay and leaves the state as it was', async () => {
    const m = await dissent();
    expect(m).toMatchObject({ disputed: true, state_after: 'extracted' });
    const r = await resolve(erin, { ref: m.audit_id, resolution: 'dissent_withdrawn' });
    expect(r).toMatchObject({ ok: true, state_after: 'extracted', disputed: false });
    expect(events().at(-1).payload.ref_kind).toBe('dissenting_check');
  });

  it('refuses a ref that is not an open check or dispute, and a dispute-less ref like the seed event', async () => {
    const d = await dispute();
    for (const ref of [1, 999]) {
      const r = await resolve(erin, { ref });
      expect(r, String(ref)).toMatchObject({ ok: false, error_code: 'ref_not_open' });
      expect(r.open_items.map((i: any) => i.audit_id)).toEqual([d.audit_id]);
    }
    expect(auditLines(dir)).toBe(d.audit_id);
  });

  it('refuses a second resolve of the same ref, and replays the same idempotency key without a second event', async () => {
    const d = await dispute();
    const first = await resolve(erin, { ref: d.audit_id, idempotency_key: 'k-res' });
    const lines = auditLines(dir);
    const again = await resolve(erin, { ref: d.audit_id, idempotency_key: 'k-res' });
    expect(again.audit_id).toBe(first.audit_id);
    expect(auditLines(dir)).toBe(lines);
    const second = await resolve(erin, { ref: d.audit_id, idempotency_key: 'k-other' });
    expect(second).toMatchObject({ ok: false, error_code: 'already_resolved' });
    expect(auditLines(dir)).toBe(lines);
  });

  it('keeps the overlay while another dispute or dissent stays open, and reports it', async () => {
    const d1 = await dispute(dave);
    const m = await dissent(bob);
    const r = await resolve(erin, { ref: d1.audit_id });
    expect(r).toMatchObject({ ok: true, disputed: true, overlay_lifted: false });
    expect(r.remaining_open).toEqual([{ audit_id: m.audit_id, kind: 'dissenting_check', operator_id: 'bob' }]);
    const r2 = await resolve(erin, { ref: m.audit_id, resolution: 'dissent_withdrawn' });
    expect(r2).toMatchObject({ ok: true, disputed: false, overlay_lifted: true });
    expect(verifyChain(events())).toEqual([]);
  });

  it('validates reason and resolution kind', async () => {
    const d = await dispute();
    expect(await resolve(erin, { ref: d.audit_id, reason: '   ' })).toMatchObject({ ok: false });
    expect((await s.client.callTool({ name: 'resolve_dispute', arguments: { spec_id: REC0.spec_id, ref: d.audit_id, resolution: 'other', reason: 'x'.repeat(501), ...ids(erin) } }) as any).isError).toBe(true);
    expect((await s.client.callTool({ name: 'resolve_dispute', arguments: { spec_id: REC0.spec_id, ref: d.audit_id, resolution: 'bogus', reason: 'x', ...ids(erin) } }) as any).isError).toBe(true);
    expect(auditLines(dir)).toBe(d.audit_id);
  });

  it('is refused on main', async () => {
    const d = await dispute();
    sh(dir, 'branch', '-m', 'main');
    const lines = auditLines(dir);
    const r = await resolve(erin, { ref: d.audit_id });
    expect(r.ok).toBe(false);
    expect(r.validation.errors.join()).toMatch(/main/);
    expect(auditLines(dir)).toBe(lines);
  });
});
