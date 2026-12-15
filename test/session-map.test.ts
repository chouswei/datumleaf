import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PACKAGE_ROOT, loadStore } from '../src/core/index.js';
import { SessionMap, partIdFromPath, rebuildMapFromGit } from '../src/service/session-map.js';
import { sh } from './fixtures/store.js';

const AT = new Date('2026-12-15T00:00:00.000Z');
const now = () => AT;

function tmpFile(): string {
  return path.join(mkdtempSync(path.join(os.tmpdir(), 'dl-smap-')), 'state', 'session-map.json');
}

describe('session map', () => {
  it('sets, gets, lists and deletes part entries, and persists them', async () => {
    const file = tmpFile();
    const map = SessionMap.open(file, { now });
    expect(map.loadProblem).toBeUndefined();
    expect(map.get('ti.ref50')).toBeUndefined();

    const e = await map.set('ti.ref50', 'mn_0123abcd', 12);
    expect(e).toEqual({ part_id: 'ti.ref50', session_id: 'mn_0123abcd', last_seq: 12, updated_at: AT.toISOString() });
    await map.set('adi.adr435', 'mn_deadbeef', 3);
    await map.set('ti.ref50', 'mn_00000001', 15); // the session was rebuilt under a new id
    expect(map.get('ti.ref50')?.session_id).toBe('mn_00000001');
    expect(map.list().map((x) => x.part_id)).toEqual(['adi.adr435', 'ti.ref50']);
    expect(map.size).toBe(2);

    const reopened = SessionMap.open(file);
    expect(reopened.list()).toEqual(map.list());

    expect(await map.delete('adi.adr435')).toBe(true);
    expect(await map.delete('adi.adr435')).toBe(false);
    expect(SessionMap.open(file).list().map((x) => x.part_id)).toEqual(['ti.ref50']);
  });

  it('keeps one entry for the catalog session', async () => {
    const file = tmpFile();
    const map = SessionMap.open(file, { now });
    expect(map.getCatalog()).toBeUndefined();
    await map.setCatalog('mn_cafe0001', 268);
    expect(SessionMap.open(file).getCatalog()).toEqual({ session_id: 'mn_cafe0001', last_seq: 268, updated_at: AT.toISOString() });
    expect(map.list()).toEqual([]);
    expect(await map.deleteCatalog()).toBe(true);
    expect(await map.deleteCatalog()).toBe(false);
    expect(SessionMap.open(file).getCatalog()).toBeUndefined();
  });

  it('writes a stable, readable file', async () => {
    const file = tmpFile();
    const map = SessionMap.open(file, { now });
    await map.set('ti.ref50', 'mn_0123abcd', 12);
    await map.setCatalog('mn_cafe0001', 268);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      format: 'datumleaf-session-map',
      version: 1,
      catalog: { session_id: 'mn_cafe0001', last_seq: 268, updated_at: AT.toISOString() },
      parts: { 'ti.ref50': { session_id: 'mn_0123abcd', last_seq: 12, updated_at: AT.toISOString() } },
    });
    expect(readFileSync(file, 'utf8').endsWith('}\n')).toBe(true);
  });

  it('rejects an invalid session id, part id or seq and writes nothing', async () => {
    const file = tmpFile();
    const map = SessionMap.open(file);
    for (const bad of ['mn_0123ABCD', 'mn_0123abc', 'mn_0123abcde', 'xx_0123abcd', 'mn_0123abcg', ' mn_0123abcd', '']) {
      expect(() => map.set('ti.ref50', bad, 1)).toThrow(/invalid MemNet session id/);
    }
    expect(() => map.setCatalog('mn_nothex!', 1)).toThrow(/invalid MemNet session id/);
    expect(() => map.set('TI.REF50', 'mn_0123abcd', 1)).toThrow(/invalid part id/);
    expect(() => map.set('ti.ref50', 'mn_0123abcd', -1)).toThrow(/invalid last_seq/);
    expect(() => map.set('ti.ref50', 'mn_0123abcd', 1.5)).toThrow(/invalid last_seq/);
    expect(map.size).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it('leaves the old file intact when a crash comes between the temp write and the rename', async () => {
    const file = tmpFile();
    const map = SessionMap.open(file, { now });
    await map.set('ti.ref50', 'mn_0123abcd', 12);
    const before = readFileSync(file, 'utf8');

    let temp = '';
    const crashing = SessionMap.open(file, {
      now,
      beforeRename: (t) => {
        temp = t;
        throw new Error('simulated crash');
      },
    });
    await expect(crashing.set('ti.ref50', 'mn_ffffffff', 13)).rejects.toThrow('simulated crash');
    await expect(crashing.set('adi.adr435', 'mn_deadbeef', 3)).rejects.toThrow('simulated crash');

    // The temp file holds the new map; the map file is untouched; memory was not changed either.
    expect(JSON.parse(readFileSync(temp, 'utf8')).parts['adi.adr435'].session_id).toBe('mn_deadbeef');
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(crashing.get('ti.ref50')?.session_id).toBe('mn_0123abcd');
    expect(crashing.get('adi.adr435')).toBeUndefined();

    // After the "restart" the old map loads and the leftover temp files are removed.
    const restarted = SessionMap.open(file);
    expect(restarted.loadProblem).toBeUndefined();
    expect(restarted.get('ti.ref50')?.session_id).toBe('mn_0123abcd');
    expect(readdirSync(path.dirname(file))).toEqual(['session-map.json']);
  });

  it('gives an empty map, without throwing, for a corrupt file, and the next write replaces it', async () => {
    const corrupt = [
      '{"format": "datumleaf-session-map", "version": 1, "catalog": null, "parts": {', // truncated
      'not json at all',
      '[]',
      JSON.stringify({ format: 'something-else', version: 1, catalog: null, parts: {} }),
      JSON.stringify({ format: 'datumleaf-session-map', version: 99, catalog: null, parts: {} }),
      JSON.stringify({ format: 'datumleaf-session-map', version: 1, catalog: null, parts: { 'ti.ref50': { session_id: 'bogus', last_seq: 1, updated_at: AT.toISOString() } } }),
      JSON.stringify({ format: 'datumleaf-session-map', version: 1, catalog: null, parts: { 'ti.ref50': { session_id: 'mn_0123abcd', last_seq: -2, updated_at: AT.toISOString() } } }),
      JSON.stringify({ format: 'datumleaf-session-map', version: 1, catalog: { session_id: 'mn_0123abcd' }, parts: {} }),
    ];
    for (const text of corrupt) {
      const file = tmpFile();
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      let map!: SessionMap;
      expect(() => (map = SessionMap.open(file))).not.toThrow();
      expect(map.loadProblem).toMatch(/corrupt session map/);
      expect(map.list()).toEqual([]);
      expect(map.getCatalog()).toBeUndefined();
      await map.set('ti.ref50', 'mn_0123abcd', 1);
      const again = SessionMap.open(file);
      expect(again.loadProblem).toBeUndefined();
      expect(again.list().map((e) => e.part_id)).toEqual(['ti.ref50']);
    }
  });

  it('starts empty when the file is missing', () => {
    const map = SessionMap.open(tmpFile());
    expect(map.loadProblem).toBeUndefined();
    expect(map.list()).toEqual([]);
  });

  it('runs writes in call order', async () => {
    const file = tmpFile();
    const map = SessionMap.open(file);
    await Promise.all([map.set('ti.ref50', 'mn_00000001', 1), map.delete('ti.ref50'), map.set('ti.ref50', 'mn_00000003', 3)]);
    expect(SessionMap.open(file).get('ti.ref50')?.session_id).toBe('mn_00000003');
  });
});

describe('rebuildMapFromGit', () => {
  it('lists every part in the repository data', () => {
    const ids = rebuildMapFromGit(PACKAGE_ROOT);
    const fromFiles = loadStore(PACKAGE_ROOT).parts.map((p) => p.data.part.id).sort();
    expect(fromFiles.length).toBeGreaterThan(0);
    expect(ids).toEqual(fromFiles);
  });

  it('reads the committed tree at a ref, not the working copy', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'dl-smap-git-'));
    sh(dir, 'init', '-q', '-b', 'main');
    sh(dir, 'config', 'user.email', 'test@example.com');
    sh(dir, 'config', 'user.name', 'test');
    const put = (rel: string) => {
      const p = path.join(dir, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, '{}\n');
    };
    put('data/parts/ex/ex1000.json');
    put('data/parts/ex/ex1100.json');
    put('data/parts/.gitkeep');
    put('data/sources/ex-ds-1.json');
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'one');
    sh(dir, 'branch', 'snapshot');
    put('data/parts/acme/a-1.json');
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'two');
    put('data/parts/acme/untracked.json');

    expect(rebuildMapFromGit(dir)).toEqual(['acme.a-1', 'ex.ex1000', 'ex.ex1100']);
    expect(rebuildMapFromGit(dir, { ref: 'snapshot' })).toEqual(['ex.ex1000', 'ex.ex1100']);
    expect(() => rebuildMapFromGit(dir, { ref: '--output=x' })).toThrow(/invalid git ref/);
  });

  it('maps part file paths to part ids', () => {
    expect(partIdFromPath('data/parts/ti/ref50.json')).toBe('ti.ref50');
    expect(partIdFromPath('data/parts/adi/ad7177-2.json')).toBe('adi.ad7177-2');
    expect(partIdFromPath('data/parts/.gitkeep')).toBeUndefined();
    expect(partIdFromPath('data/parts/ti/deep/ref50.json')).toBeUndefined();
    expect(partIdFromPath('data/sources/ti-slys025b.json')).toBeUndefined();
  });
});
