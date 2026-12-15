/** Minimal reader for `enum def Name { a; b; }` blocks in the exported SysML model (sysml-models/). */
export function parseSysmlEnums(text: string): Map<string, string[]> {
  const noComments = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const out = new Map<string, string[]>();
  const re = /enum\s+def\s+(\w+)\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noComments))) {
    const lits = m[2]
      .split(';')
      .map((s) => s.trim().replace(/^enum\s+/, ''))
      .filter(Boolean);
    out.set(m[1], lits);
  }
  return out;
}

/** vocabulary domain -> SysML enum def name */
export const DOMAIN_ENUM: Record<string, string> = {
  vref: 'VrefParameter',
  adc: 'AdcParameter',
  pm: 'PowerMonitorParameter',
  common: 'CommonParameter',
};
