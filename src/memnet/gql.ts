/**
 * GQL text for MemNet, built only from validated values (issue #17, docs/BACKEND-MEMNET.md section 3).
 *
 * No contributor string is ever pasted into a statement as it came. Labels and property keys come from constants in
 * this folder and must match KEY. Every value goes through `lit`: strings are quoted with `\` and `'` escaped and are
 * refused when they hold a control character (one statement is one line, so a newline would start a new statement);
 * numbers are written as plain decimals (MemNet reads `2e-05` as a parse error); free text and whole records go in as
 * base64 (`b64`), whose alphabet needs no escaping.
 */

export type Scalar = string | number | null;
export type Props = Record<string, Scalar>;

/** A label or property key. Only constants from this folder are used; anything else is refused. */
export const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

export class GqlValueError extends Error {}

function key(k: string): string {
  if (!KEY.test(k)) throw new GqlValueError(`not a valid label or property key: ${JSON.stringify(k)}`);
  return k;
}

/** A number as MemNet can read it: an integer or a plain decimal, never scientific notation. */
export function plainDecimal(x: number): string {
  if (!Number.isFinite(x)) throw new GqlValueError(`not a finite number: ${x}`);
  if (Object.is(x, -0)) return '0';
  const s = String(x);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = '', expText] = m;
  const exp = Number(expText);
  const digits = int + frac;
  const point = int.length + exp; // where the decimal point falls in `digits`
  let out: string;
  if (point <= 0) out = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) out = digits + '0'.repeat(point - digits.length);
  else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
  out = out.replace(/^0+(?=\d)/, '');
  if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
  return sign + out;
}

/** A string literal: single-quoted, `\` and `'` escaped. Refuses control characters. */
export function str(v: string): string {
  if (typeof v !== 'string') throw new GqlValueError(`not a string: ${JSON.stringify(v)}`);
  if (CONTROL.test(v)) throw new GqlValueError(`refused a value with a control character or line break: ${JSON.stringify(v.slice(0, 40))}`);
  return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** One value as GQL text. */
export function lit(v: Scalar): string {
  if (v === null) return 'null';
  if (typeof v === 'number') return plainDecimal(v);
  return str(v);
}

/** A JSON value as base64 of its exact JSON text (key order kept, so it reads back byte-identical). */
export function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

export function unb64<T>(text: unknown): T {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new Error('not base64 text');
  return JSON.parse(Buffer.from(text, 'base64').toString('utf8')) as T;
}

const props = (p: Props) => `{${Object.entries(p).map(([k, v]) => `${key(k)}:${lit(v)}`).join(',')}}`;

/** `CREATE (:L {k:v,...})` */
export function create(label: string, p: Props): string {
  return `CREATE (:${key(label)} ${props(p)})`;
}

/**
 * `MATCH (n:L {k:v,...}) SET n.k = v, ...`. When nothing matches, MemNet refuses the whole batch and writes nothing
 * (measured in the spike, section 8), which is what makes a HEAD match a revision guard.
 */
export function matchSet(label: string, match: Props, set: Props): string {
  const sets = Object.entries(set).map(([k, v]) => `n.${key(k)} = ${lit(v)}`);
  if (!sets.length) throw new GqlValueError('matchSet needs at least one property to set');
  return `MATCH (n:${key(label)} ${props(match)}) SET ${sets.join(', ')}`;
}

export interface ReadQuery {
  label: string;
  match?: Props;
  /** keyset paging: only rows whose `orderBy` is above this value */
  after?: number;
  /** a whole-number property every row has, unique within the match */
  orderBy: string;
  fields: string[];
  limit: number;
}

/** A bounded `gql_read` query (MemNet #346): `MATCH ... [WHERE n.o > x] RETURN n.a, ... ORDER BY n.o LIMIT k`. */
export function readQuery(q: ReadQuery): string {
  if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 500) throw new GqlValueError(`gql_read LIMIT must be 1 to 500, got ${q.limit}`);
  const m = q.match && Object.keys(q.match).length ? ` ${props(q.match)}` : '';
  const where = q.after === undefined ? '' : ` WHERE n.${key(q.orderBy)} > ${plainDecimal(q.after)}`;
  const fields = [...new Set([q.orderBy, ...q.fields])].map((f) => `n.${key(f)}`).join(', ');
  return `MATCH (n:${key(q.label)}${m})${where} RETURN ${fields} ORDER BY n.${key(q.orderBy)} LIMIT ${q.limit}`;
}
