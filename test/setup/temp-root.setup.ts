// Per-worker setup: make sure the worker (and anything it spawns) uses the
// run's temp root from the global setup, even if the pool started its
// workers with an older copy of the environment. os.tmpdir() reads these
// variables at call time.
import { inject } from 'vitest';

const root = inject('tmpRoot');
if (root) {
  process.env.TMPDIR = root;
  process.env.TMP = root;
  process.env.TEMP = root;
}
