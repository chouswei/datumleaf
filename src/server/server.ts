import { readFileSync } from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { GitStore, PACKAGE_ROOT, defaultKeyFile, type StorePort } from '../core/index.js';
import type { Ctx } from './apply.js';
import { registerTools } from './tools.js';

export interface ServerOptions {
  /** the data repository: contains data/, optionally config/ vocab/ */
  dataDir: string;
  /** private key file for signing writes; default DATUMLEAF_KEY_FILE or ~/.config/datumleaf/operator.key. Read at write time, never kept in memory or logged. */
  keyFile?: string;
  /** where parts, sources and the audit log live; default a GitStore on dataDir (config/ and vocab/ always come from dataDir) */
  store?: StorePort;
}

export const TOOL_NAMES = [
  'resolve_part', 'get_specs', 'compare_parts', 'search_by_spec', 'cite', 'list_parameters', 'get_source', 'explain_discrepancy', 'get_history',
  'edit_spec', 'add_part', 'add_source', 'check_record', 'verify_record', 'dispute', 'revert_edit', 'resolve_dispute',
] as const;

export function createServer(opts: ServerOptions): McpServer {
  const version = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version as string;
  const root = path.resolve(opts.dataDir);
  const ctx: Ctx = {
    root,
    store: opts.store ?? new GitStore(root),
    queue: Promise.resolve(),
    keyFile: path.resolve(opts.keyFile ?? defaultKeyFile()),
    cache: new Map(),
  };
  const server = new McpServer(
    { name: 'datumleaf', version },
    { instructions: 'Datumleaf: cited electronic part specifications with evidence states (extracted, checked, verified) and a disputed overlay. States are evidence levels, not guarantees; the manufacturer datasheet governs. Never returns distributor data; follow the `related` block to pcbparts. Writes commit to the data repository\'s current work branch and are refused on main.' },
  );
  registerTools(server, ctx);
  return server;
}
