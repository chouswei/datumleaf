import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Principal } from '../core/index.js';
import type { Built, Ctx } from '../server/apply.js';
import { registerTools } from '../server/tools.js';
import { ToolError, type Json, type View } from '../server/view.js';
import { WRITE_BUILDERS } from '../server/write.js';
import { hostedReject, prepare, type HostedCtx, type HostedWriteRequest } from './prepare.js';
import { submit } from './submit.js';

/**
 * Hosted writes over MCP (issue #21): the two tools the hosted service offers in place of the local write tools.
 *
 *   prepare_write  { tool, key_id, idempotency_key, agent_attestation, run_id, declaration, dry_run?, args }
 *                  `tool` names one of the local write tools; `args` are that tool's own arguments, checked with the
 *                  local tool's zod schema and planned by the same build function the local tool uses
 *                  (src/server/write.ts WRITE_BUILDERS). Calls prepare() (src/service/prepare.ts).
 *   submit_write   { prepare_id, key_id, signature }: calls submit() (src/service/submit.ts).
 *
 * The service never signs a contributor write: the contributor signs `signing_text` with their own key, off the service.
 * Results are the hosted envelopes as JSON text, as the read tools return theirs.
 */

export const HOSTED_WRITE_TOOL_NAMES = ['prepare_write', 'submit_write'] as const;

/** The fields every write takes at the top level of prepare_write, not under `args`. */
const COMMON_KEYS = ['idempotency_key', 'agent_attestation', 'run_id', 'declaration', 'dry_run'] as const;

type Shape = Record<string, z.ZodType>;

/**
 * The local write tools' input shapes, read from registerTools itself (tools.ts) so the two never drift: registerTools
 * runs against a recorder that keeps each non-read-only tool's inputSchema. No handler is called and the ctx is unused.
 */
function localWriteShapes(): Map<string, Shape> {
  const shapes = new Map<string, Shape>();
  const recorder = {
    registerTool: (name: string, config: { inputSchema?: Shape; annotations?: { readOnlyHint?: boolean } }) => {
      if (config.annotations?.readOnlyHint === false && config.inputSchema) shapes.set(name, config.inputSchema);
      return {};
    },
  };
  registerTools(recorder as unknown as McpServer, {} as Ctx);
  return shapes;
}

const omit = (shape: Shape, keys: readonly string[]): Shape => Object.fromEntries(Object.entries(shape).filter(([k]) => !keys.includes(k)));
const pick = (shape: Shape, keys: readonly string[]): Shape => Object.fromEntries(Object.entries(shape).filter(([k]) => keys.includes(k)));

function respond(out: Json) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }], ...(out.ok === false || out.error ? { isError: true } : {}) };
}

function guard<A>(f: (a: A) => Promise<Json>) {
  return async (a: A) => {
    try {
      return respond(await f(a));
    } catch (e) {
      if (e instanceof ToolError) return respond({ ok: false, error: e.message });
      // the detail (which can name files and paths) goes to the operator's stderr only, never to the anonymous client
      console.error(`datumleaf-hosted: internal error in a write tool: ${e instanceof Error ? e.message : String(e)}`);
      return respond(hostedReject('internal', ['internal error'], { retryable: false }));
    }
  };
}

const issues = (e: z.ZodError, prefix: string) => e.issues.map((i) => `${[prefix, ...i.path.map(String)].join('.')}: ${i.message}`);

export function registerHostedWriteTools(server: McpServer, ctx: HostedCtx): void {
  const shapes = localWriteShapes();
  const builders = WRITE_BUILDERS as Record<string, (a: any) => (view: View, who: Principal) => Built>;
  const names = [...shapes.keys()].filter((n) => n in builders);
  if (!names.length) throw new Error('hosted-tools: no local write tool has both a schema (tools.ts) and a builder (write.ts)');
  const argSchemas = new Map(names.map((n) => [n, z.object(omit(shapes.get(n)!, COMMON_KEYS))]));
  const common = pick(shapes.get(names[0])!, COMMON_KEYS.filter((k) => k !== 'dry_run'));

  const prepareShape = {
    tool: z.enum(names as [string, ...string[]]).describe(`the write to prepare: one of ${names.join(', ')}`),
    key_id: z.string().min(1).max(128).describe('key_id (hex sha256 of the raw public key) of your enrolled contributor key; you sign with it'),
    ...common,
    dry_run: z.boolean().optional().describe('validate and preview only; nothing is prepared'),
    args: z.record(z.string(), z.unknown()).describe('the arguments of the named write tool, without the common fields above'),
  };
  server.registerTool('prepare_write', {
    description: 'Hosted write, step 1 of 2. Validates one write (tool and its args, as the local write tool of that name takes them) for your enrolled contributor key, gives the event its place in the chain and returns `signing_text` and a `prepare_id` that expires. Sign the UTF-8 bytes of signing_text with your own ed25519 key (base64) and call submit_write. Nothing is stored here.',
    inputSchema: prepareShape,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guard(async (a: any) => {
    const schema = argSchemas.get(a.tool);
    if (!schema) return hostedReject('invalid_request', [`tool must be one of ${names.join(', ')}`]);
    const parsed = schema.safeParse(a.args ?? {});
    if (!parsed.success) return hostedReject('invalid_request', issues(parsed.error, 'args'));
    const toolArgs = { ...(parsed.data as Json), idempotency_key: a.idempotency_key, agent_attestation: a.agent_attestation, run_id: a.run_id, declaration: a.declaration, ...(a.dry_run !== undefined ? { dry_run: a.dry_run } : {}) };
    const req: HostedWriteRequest = {
      tool: a.tool, key_id: a.key_id, idempotency_key: a.idempotency_key, agent_attestation: a.agent_attestation, run_id: a.run_id, declaration: a.declaration,
      ...(a.dry_run !== undefined ? { dry_run: a.dry_run } : {}),
      build: builders[a.tool](toolArgs),
    };
    return prepare(ctx, req);
  }) as any);

  server.registerTool('submit_write', {
    description: 'Hosted write, step 2 of 2. Stores the prepared event with your signature: prepare_id from prepare_write, the key_id that signed, and the base64 ed25519 signature over the UTF-8 bytes of signing_text. A failed signature leaves the prepare usable until it expires; chain_moved returns a freshly prepared event to sign.',
    inputSchema: {
      prepare_id: z.string().min(1).max(64),
      key_id: z.string().min(1).max(128),
      signature: z.string().min(1).max(256).describe('base64 ed25519 signature over the UTF-8 bytes of signing_text'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, guard(async (a: { prepare_id: string; key_id: string; signature: string }) => submit(ctx, { prepare_id: a.prepare_id, key_id: a.key_id, signature: a.signature })) as any);
}
