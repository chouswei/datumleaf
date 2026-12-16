import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // One temp root per run: every mkdtempSync(os.tmpdir()) in tests and
    // fixtures lands under it, and teardown removes it (issue #74).
    globalSetup: ['test/setup/temp-root.global.ts'],
    setupFiles: ['test/setup/temp-root.setup.ts'],
  },
});
