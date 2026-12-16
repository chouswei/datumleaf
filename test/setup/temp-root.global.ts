// Vitest global setup: make one temp root per run, point TMPDIR at it so
// every os.tmpdir() call in tests, fixtures and spawned git lands inside it,
// and remove it in teardown. A crash that skips teardown leaves only this
// one folder behind.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GlobalSetupContext } from 'vitest/node';

const TMP_VARS = ['TMPDIR', 'TMP', 'TEMP'] as const;

export default function setup({ provide }: GlobalSetupContext): () => void {
  const saved = TMP_VARS.map((k) => [k, process.env[k]] as const);
  const root = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-vitest-'));
  for (const k of TMP_VARS) process.env[k] = root;
  provide('tmpRoot', root);

  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(root, { recursive: true, force: true });
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    tmpRoot: string;
  }
}
