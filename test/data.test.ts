import { describe, expect, it } from 'vitest';
import { PACKAGE_ROOT, formatIssue, validateRepo, verifyChain, loadStore } from '../src/core/index.js';

// Runs the same checks as `npm run validate` against the real data in this repository.
describe('repository data', () => {
  const issues = validateRepo(PACKAGE_ROOT);
  it('has no validation errors', () => {
    const errors = issues.filter((i) => i.severity === 'error').map(formatIssue);
    expect(errors).toEqual([]);
  });
  it('reports warnings for review', () => {
    const warnings = issues.filter((i) => i.severity === 'warning').map(formatIssue);
    if (warnings.length) console.log(warnings.join('\n'));
    expect(true).toBe(true);
  });
  it('has an intact audit hash chain', () => {
    const store = loadStore(PACKAGE_ROOT);
    expect(store.events.length).toBeGreaterThan(0);
    expect(verifyChain(store.events)).toEqual([]);
  });
});
