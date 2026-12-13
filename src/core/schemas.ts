import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import type { ValidateFunction } from 'ajv/dist/2020.js';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SCHEMA_DIR = path.join(PACKAGE_ROOT, 'schema');

export type SchemaKind = 'part' | 'record' | 'source' | 'event' | 'operators';

let cache: Record<SchemaKind, ValidateFunction> | undefined;

function build(): Record<SchemaKind, ValidateFunction> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  (addFormats as unknown as (a: unknown) => void)(ajv);
  for (const f of readdirSync(SCHEMA_DIR)) {
    if (f.endsWith('.schema.json')) ajv.addSchema(JSON.parse(readFileSync(path.join(SCHEMA_DIR, f), 'utf8')));
  }
  const get = (f: string) => ajv.getSchema(`https://datumleaf.dev/schema/${f}`)!;
  return {
    part: get('part-file.schema.json'),
    record: get('spec-record.schema.json'),
    source: get('source.schema.json'),
    event: get('history-event.schema.json'),
    operators: get('operators.schema.json'),
  };
}

/** Returns a list of one-line schema errors (empty when valid). */
export function schemaErrors(kind: SchemaKind, data: unknown): string[] {
  cache ??= build();
  const v = cache[kind];
  if (v(data)) return [];
  return (v.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}${e.params && 'additionalProperty' in e.params ? ` (${String((e.params as any).additionalProperty)})` : ''}`);
}
