import path from 'node:path';
import { formatIssue, validateRepo } from '../core/index.js';

const root = path.resolve(process.argv[2] ?? process.cwd());
const issues = validateRepo(root);
const errors = issues.filter((i) => i.severity === 'error');
const warnings = issues.filter((i) => i.severity === 'warning');
for (const i of [...errors, ...warnings]) console.log(formatIssue(i));
console.log(`validate: ${errors.length} error(s), ${warnings.length} warning(s)`);
process.exit(errors.length ? 1 : 0);
