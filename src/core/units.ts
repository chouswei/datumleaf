import type { Quantity, UnitDef } from './types.js';

export class UnitTable {
  private byCode = new Map<string, UnitDef>();
  constructor(units: UnitDef[]) {
    for (const u of units) this.byCode.set(u.code, u);
  }
  get(code: string): UnitDef | undefined {
    return this.byCode.get(code);
  }
  has(code: string): boolean {
    return this.byCode.has(code);
  }
  /** SI value of `value` expressed in `code`; undefined when the unit is unknown. */
  toSI(value: number, code: string): { si_value: number; si_unit: string; dimension: string } | undefined {
    const u = this.byCode.get(code);
    if (!u) return undefined;
    return { si_value: value * u.si_factor + (u.si_offset ?? 0), si_unit: u.si_unit, dimension: u.dimension };
  }
  /** Value in unit `code` for an SI value (inverse of toSI); undefined when the unit is unknown. */
  fromSI(si: number, code: string): number | undefined {
    const u = this.byCode.get(code);
    if (!u) return undefined;
    return Number(((si - (u.si_offset ?? 0)) / u.si_factor).toPrecision(12));
  }
  /** Fill si_value and si_unit for a value in a known unit. */
  quantity(value: number, code: string): Quantity {
    const s = this.toSI(value, code);
    if (!s) throw new Error(`unknown unit ${code}`);
    return { value, unit_ucum: code, si_value: s.si_value, si_unit: s.si_unit };
  }
}

export function relClose(a: number, b: number, tol: number): boolean {
  if (a === b) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= tol * scale;
}
