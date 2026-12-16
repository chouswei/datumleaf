import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { currentVersion, type StorePort } from '../core/index.js';
import type { Ctx, Envelope } from './apply.js';
import * as R from './read.js';
import { ToolError, loadView, type Json, type View } from './view.js';
import * as W from './write.js';

const stat = z.enum(['min', 'typ', 'max']);
const state = z.enum(['extracted', 'checked', 'verified']);
const minState = state.default('extracted').describe('lowest evidence state to return: extracted (default), checked or verified. The disputed overlay is reported, never filtered.');
const quantity = z.object({ value: z.number(), unit: z.string().describe('UCUM code from vocab/units.json, e.g. "V", "mV", "[ppm]/Cel"') });
const atConditions = z.record(z.string(), quantity).optional().describe('condition name -> value+unit, e.g. {"ambient_temperature": {"value": 25, "unit": "Cel"}}. Records that do not state the condition are kept and flagged "unspecified".');
const citation = z.object({
  source_id: z.string(), sha256: z.string().describe('64 hex; must equal the source\'s registered sha256'), pdf_page: z.number().int().min(1),
  printed_page: z.union([z.string(), z.number()]).nullable().optional(), table_id: z.string().min(1).max(200), row_label: z.string().min(1).max(120),
  quote: z.string().max(200).optional(),
});
const checkCitation = z.object({ source_id: z.string(), sha256: z.string(), pdf_page: z.number().int().min(1), table_id: z.string().min(1).max(200), row_label: z.string().min(1).max(120) });
const conditions = z.object({
  table_defaults: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  row: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  by_statistic_overrides: z.record(z.string(), z.record(z.string(), z.record(z.string(), z.unknown()))).optional(),
  condition_text: z.string().max(300).optional().describe('the conditions as printed in the datasheet'),
});
const attestation = z.object({
  operator_id: z.string().min(1).max(80), agent_label: z.string().min(1).max(80), model_family: z.string().min(1).max(40), model_id: z.string().min(1).max(80),
  client_version: z.string().max(80), run_id: z.string().min(1).max(80), accessed_pdf_sha256: z.string().describe('sha256 of the exact PDF you read'),
});
const common = {
  idempotency_key: z.string().min(1).max(120).describe('a retry with the same key returns the original result and writes no second event'),
  agent_attestation: attestation,
  run_id: z.string().min(1).max(80).describe('fresh per agent session; must equal agent_attestation.run_id'),
  declaration: z.object({ facts_only: z.boolean(), no_distributor_data: z.boolean() }).describe('both must be true: you recorded facts only, and nothing came from a distributor'),
};
const filter = z.object({ parameter: z.string(), op: z.enum(['<', '<=', '>', '>=', '=']), value: z.number(), unit: z.string(), stat: stat.optional().describe('default: max for < and <=, min for > and >=') });

type Handler<A> = (a: A) => Json | Promise<Json>;

function respond(out: Json) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }], ...(out.ok === false || out.error ? { isError: true } : {}) };
}

function guard<A>(f: Handler<A>) {
  return async (a: A) => {
    try {
      return respond(await f(a));
    } catch (e) {
      if (e instanceof ToolError) return respond({ ok: false, error: e.message });
      return respond({ ok: false, error: `internal error: ${(e as Error).message}` });
    }
  };
}

/** Adds the check verdict, independence result and tally to a check_record envelope. */
async function withCheck(ctx: Ctx, pending: Promise<Envelope>, specId: string): Promise<Json> {
  const env = await pending;
  if (!env.ok || env.audit_id === null) return env;
  const v = await loadView(ctx);
  const cur = currentVersion(v.R, specId);
  const c = cur && v.R.versions.get(specId)!.flatMap((x) => x.checks).find((x) => x.seq === env.audit_id);
  const ver = c ? v.R.versions.get(specId)!.find((x) => x.checks.includes(c))! : undefined;
  if (!c || !ver) return env;
  return {
    ...env, check_id: c.seq, verdict: c.verdict, independence: W.independenceOf(c.reasons),
    agreeing_independent_checks: ver.checks.filter((x) => x.counted && x.verdict === 'match').length,
    dissent_open: ver.checks.some((x) => x.counted && x.verdict === 'mismatch' && !x.resolved),
  };
}

/**
 * #20: an answer built from a fallback snapshot is marked degraded true with as_of, the last seq of that snapshot. The
 * mark comes from the view's own data (the snapshot it was built from), never from a later health() call, so a store
 * that changes mode while the read is in flight cannot mark a SQLite answer or unmark a fallback one. Normal answers
 * gain nothing.
 */
function degradedMark(v: View, out: Json): Json {
  return v.degraded ? { ...out, degraded: true, as_of: v.degraded.as_of } : out;
}

/** The 9 read tools, registered on every server; the hosted HTTP server (#21) registers these alone. */
export const READ_TOOL_NAMES = [
  'resolve_part', 'get_specs', 'compare_parts', 'search_by_spec', 'cite', 'list_parameters', 'get_source', 'explain_discrepancy', 'get_history',
] as const;

export interface RegisterToolsOptions {
  /** register the local write tools (signing with the operator key file); default true. The hosted server registers its read tools with registerReadTools instead. */
  localWrites?: boolean;
}

/** What the read tools need: the data root and the store, never the key file (the hosted service has none). */
export interface ReadCtx {
  root: string;
  store: StorePort;
}

/** Registers the 9 read tools (READ_TOOL_NAMES) alone. The hosted HTTP server (#21) calls this; registerTools calls it first. */
export function registerReadTools(server: McpServer, ctx: ReadCtx): void {
  const read = <S extends z.ZodRawShape>(name: (typeof READ_TOOL_NAMES)[number], description: string, shape: S, f: (v: Awaited<ReturnType<typeof loadView>>, a: z.infer<z.ZodObject<S>>) => Json) =>
    server.registerTool(name, { description, inputSchema: shape, annotations: { readOnlyHint: true, openWorldHint: false } }, guard(async (a: z.infer<z.ZodObject<S>>) => {
      const v = await loadView(ctx);
      return degradedMark(v, f(v, a));
    }) as any);

  read('resolve_part', 'Resolve an MPN or family to the part: family, grade, variant, orderable-to-grade map with its source, coverage flags. A part shell with no source returns "not covered". The `related` block names the pcbparts calls to make next.',
    { mpn: z.string().optional(), family: z.string().optional(), manufacturer: z.string().optional(), min_state: minState }, (v, a) => R.resolvePart(v, a));
  read('get_specs', 'What the datasheet guarantees for a part: records with values, unit, conditions, source, state, disputed overlay and confidence. Empty with "not covered" when absent.',
    { part: z.string().describe('part id, family or MPN'), grade: z.string().optional(), parameters: z.array(z.string()).optional().describe('ids, names or aliases; see list_parameters'), stat: stat.optional(), at_conditions: atConditions, min_state: minState }, (v, a) => R.getSpecs(v, a));
  read('compare_parts', 'Aligned comparison of parts on parameters. Records stated under different conditions, measures, limit kinds, grades or source files are flagged as incomparable instead of being hidden.',
    { parts: z.array(z.string()).min(1), parameters: z.array(z.string()).min(1), at_conditions: atConditions, stat: stat.optional(), min_state: minState }, (v, a) => R.compareParts(v, a));
  read('search_by_spec', 'Find parts whose cited record satisfies filters on guaranteed bounds, unit-normalised. Returns the satisfying record for each filter. Semantic candidate search stays in pcbparts.',
    { family: z.string().optional(), filters: z.array(filter).min(1), verified_only: z.boolean().optional(), min_state: minState }, (v, a) => R.searchBySpec(v, a));
  read('cite', 'Formatted citation of one record: document, revision, page, table, row, sha256, and how to check it against the manufacturer\'s file.',
    { spec_id: z.string(), min_state: minState }, (v, a) => R.cite(v, a));
  read('list_parameters', 'Controlled parameter vocabulary with units, aliases and which parts have records for each.',
    { family: z.string().optional(), domain: z.enum(['vref', 'adc', 'pm', 'common']).optional(), min_state: minState }, (v, a) => R.listParameters(v, a));
  read('get_source', 'Metadata of one source document: sha256, revision, status, attestation count, hash consensus, verification coverage of the records citing it.',
    { document_id: z.string(), min_state: minState }, (v, a) => R.getSource(v, a));
  read('explain_discrepancy', 'Other records or revisions for the same parameter that disagree with this one, the datasheet\'s own notes, and open dissent or disputes.',
    { spec_id: z.string(), min_state: minState }, (v, a) => R.explainDiscrepancy(v, a));
  read('get_history', 'Ordered audit events for one record (create, edit, check, verify, dispute, resolve, revert) with principal and client, and whether the hash chain is intact.',
    { spec_id: z.string(), min_state: minState }, (v, a) => R.getHistory(v, a));
}

export function registerTools(server: McpServer, ctx: Ctx, o: RegisterToolsOptions = {}): void {
  registerReadTools(server, ctx);
  if (o.localWrites === false) return;

  const writeTool = <S extends z.ZodRawShape>(name: string, description: string, shape: S, f: (a: any) => Json | Promise<Json>) =>
    server.registerTool(name, { description, inputSchema: { ...shape, ...common }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }, guard(f) as any);

  const change = z.object({
    values: z.object({
      min: quantity.nullable().optional(), typ: quantity.nullable().optional(), max: quantity.nullable().optional(), symmetric: z.boolean().optional(),
      measure: z.enum(['rms', 'pp']).nullable().optional(), scales_with: z.string().nullable().optional(),
      limit_kind: z.partialRecord(stat, z.enum(['guaranteed', 'typical', 'characterized', 'designedNotTested'])).optional(),
    }).optional(),
    conditions: conditions.optional(), notes: z.array(z.string().max(300)).max(10).optional(),
    symbol_in_datasheet: z.string().max(60).optional(), name_in_datasheet: z.string().max(120).optional(),
  });
  writeTool('edit_spec', 'Create or edit one spec record (one parameter, one condition set, one table row). base_version is required: 0 to create, otherwise the current version; a stale one is rejected with the current record. The result starts at `extracted`; the record\'s own extraction never counts toward promotion. dry_run previews validation and diff.',
    { spec_id: z.string().optional(), part_id: z.string().optional(), parameter_id: z.string().optional(), grade: z.string().nullable().optional(), condition_summary: z.string().optional().describe('short [a-z0-9.+_-] label for a new spec_id'), base_version: z.number().int().min(0), change, citation, rationale: z.string().max(500).optional(), dry_run: z.boolean().optional() },
    (a) => W.editSpec(ctx, a));
  writeTool('add_part', 'Create a part (or extend one with new grades and orderables). Each orderable-to-grade mapping needs a citation to the ordering table. With no orderables the part is a "no_source" shell.',
    { manufacturer: z.string(), manufacturer_slug: z.string().optional(), family: z.string(), family_slug: z.string().optional(), variants: z.array(z.string()).optional(), category: z.enum(['vref', 'adc', 'power_monitor']), grades: z.array(z.object({ id: z.string(), name: z.string().max(60) })), orderables: z.array(z.object({ mpn: z.string(), grade: z.string().nullable(), variant: z.string().optional(), citation })) },
    (a) => W.addPart(ctx, a));
  writeTool('add_source', 'Register a manufacturer document by the sha256 of the exact file you read. Distributor hosts are rejected. The same sha256 adds your attestation to the existing source (idempotent). The same URL with a new sha256 creates a new source and flags the old one possibly_superseded. Never uploads or fetches the PDF.',
    { url: z.string(), manufacturer: z.string(), title: z.string().max(200), document_type: z.enum(['datasheet', 'errata', 'app_note', 'other']), revision: z.string().max(120), doc_date: z.string().max(40), sha256: z.string().regex(/^[0-9a-f]{64}$/), byte_size: z.number().int().min(1), page_count: z.number().int().min(1), text_layer_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(), document_id: z.string().optional(), access_declaration: z.object({ public_manufacturer_url: z.boolean(), no_login: z.boolean(), no_nda: z.boolean() }) },
    (a) => W.addSource(ctx, a));
  writeTool('check_record', 'Submit your own independent re-reading of a record version. Match + independent moves extracted to checked; a mismatch opens the disputed overlay. Returns the verdict, the independence rules that passed or failed, and the tally. Independence is enforced: the operator and key lineage come from your signing key, not from the call.',
    { spec_id: z.string(), record_version: z.number().int().min(1), mode: z.enum(['check', 'mismatch']), re_extracted: z.object({ values: z.object({ min: quantity.nullable().optional(), typ: quantity.nullable().optional(), max: quantity.nullable().optional(), symmetric: z.boolean().optional(), measure: z.enum(['rms', 'pp']).optional() }), conditions, grade: z.string().nullable().optional() }), citation: checkCitation, evidence_excerpt: z.string().max(200).optional(), note: z.string().max(300).optional() },
    (a) => withCheck(ctx, W.checkRecord(ctx, a), a.spec_id));
  writeTool('verify_record', 'Promote checked to verified when the rules hold (path A: 3 agreeing independent checks, 3 operators, 2 model families, hash consensus; path B: trusted operator). When they do not, nothing is written and the unmet conditions are returned.',
    { spec_id: z.string(), record_version: z.number().int().min(1), justification: z.string().max(300).optional() }, (a) => W.verifyRecord(ctx, a));
  writeTool('dispute', 'Dispute a record, part or source. A dispute on a record sets the disputed overlay: nothing is promoted while it is open. Evidence (a citation) is required except for vandalism and license_concern. Only a maintainer closes it.',
    { target: z.object({ spec_id: z.string().optional(), record_version: z.number().int().min(1).optional(), part_id: z.string().optional(), source_id: z.string().optional() }), reason: z.enum(W.DISPUTE_REASONS), evidence: citation.extend({ proposed_value: quantity.optional() }).optional() }, (a) => W.dispute(ctx, a));
  writeTool('revert_edit', 'Restore an earlier version of a record as a NEW version (history is never rewritten). Maintainers, or trusted operators on their own edits (config/trust.json).',
    { spec_id: z.string(), record_version: z.number().int().min(1).describe('the version whose content to restore'), reason: z.string().min(1).max(300), dispute_id: z.number().int().optional() }, (a) => W.revertEdit(ctx, a));
  writeTool('resolve_dispute', 'MAINTAINER ONLY (operator listed in config/trust.json maintainers[]). Close one open dissenting check or dispute on a record by its audit id, with a resolution kind and a reason. Appends a `resolve` event; the record\'s evidence state is never edited, and the disputed overlay lifts only when no other open check or dispute remains (they are listed in `remaining_open`). Refuses non-maintainers (error_code not_maintainer), a ref that is not open on the current version (ref_not_open, already_resolved) and main.',
    { spec_id: z.string(), ref: z.number().int().min(1).describe('audit id of the open dissenting check or dispute to close (see explain_discrepancy)'), resolution: z.enum(W.RESOLUTION_KINDS), reason: z.string().min(1).max(500), dry_run: z.boolean().optional() }, (a) => W.resolveDispute(ctx, a));
}
