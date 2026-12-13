import { describe, expect, it } from 'vitest';
import { loadStore } from '../src/core/index.js';
import { makeStore } from './fixtures/store.js';

describe('UnitTable.fromSI', () => {
  const { units } = loadStore(makeStore());
  it('inverts toSI, including offsets', () => {
    const k = units.toSI(25, 'Cel')!;
    expect(units.fromSI(k.si_value, 'Cel')).toBeCloseTo(25, 9);
    const p = units.toSI(3, '[ppm]/Cel')!;
    expect(units.fromSI(p.si_value, '[ppm]/Cel')).toBe(3);
  });
  it('is undefined for an unknown unit', () => {
    expect(units.fromSI(1, 'furlong')).toBeUndefined();
  });
});
