#!/usr/bin/env node
// Run the test suite with TMPDIR, TMP and TEMP pointed at a fresh empty
// folder, then fail if the run left anything there other than Node's
// node-compile-cache. Guards the vitest global setup that removes its
// per-run temp root in teardown (issues #74, #90).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ALLOWED = new Set(['node-compile-cache']);

const dir = mkdtempSync(path.join(os.tmpdir(), 'datumleaf-tempcheck-'));
let code = 1;
try {
  const env = { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir };
  const run = spawnSync('npm', ['test'], {
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32',
  });
  const testCode = run.status ?? 1;

  const left = readdirSync(dir).filter((name) => !ALLOWED.has(name)).sort();
  if (left.length > 0) {
    console.error(
      `\ncheck-test-temp: the test run left ${left.length} item(s) in its temp dir ${dir}:`,
    );
    for (const name of left) console.error(`  ${name}`);
    console.error('Tests must clean up their temp files (see test/setup/temp-root.global.ts).');
    code = 1;
  } else {
    console.log(`\ncheck-test-temp: temp dir clean after the test run (tests exited with code ${testCode}).`);
    code = testCode;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
