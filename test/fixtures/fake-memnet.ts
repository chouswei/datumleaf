// A fake MemNet behind a fake product gateway, on a loopback TCP port, for tests. Not MemNet: it implements only the
// commands and the small GQL subset the Datumleaf client sends (src/memnet/client.ts COMMANDS, src/memnet/gql.ts), with
// the behaviour the design measured or read: minted mn_ ids, a batch that is refused whole when a MATCH finds nothing
// or a value does not parse (scientific notation included), MATCH never seeing nodes created in its own batch,
// --durable refused when persistence is off, a bounded gql_read with a LIMIT of 1 to 500.
import { randomBytes } from 'node:crypto';
import net from 'node:net';

type Value = string | number | null;
interface Node { label: string; props: Record<string, Value> }
interface Session { schema: Map<string, string[]>; nodes: Node[] }
export interface Reply { exit: number; stdout: string; stderr: string }

const fail = (stderr: string): Reply => ({ exit: 1, stdout: '', stderr: stderr + '\n' });
const ok = (stdout = '', stderr = ''): Reply => ({ exit: 0, stdout, stderr });

class ParseError extends Error {}

/** A tiny reader for the GQL subset. */
class Reader {
  i = 0;
  constructor(readonly s: string) {}
  ws() { while (this.s[this.i] === ' ') this.i++; }
  eat(t: string) { this.ws(); if (!this.s.startsWith(t, this.i)) throw new ParseError(`expected ${t} at ${this.i}`); this.i += t.length; }
  tryEat(t: string) { this.ws(); if (this.s.startsWith(t, this.i)) { this.i += t.length; return true; } return false; }
  ident() { this.ws(); const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i)); if (!m) throw new ParseError(`expected a name at ${this.i}`); this.i += m[0].length; return m[0]; }
  value(): Value {
    this.ws();
    if (this.s[this.i] === "'") {
      let out = '';
      this.i++;
      for (;;) {
        const c = this.s[this.i++];
        if (c === undefined) throw new ParseError('unterminated string');
        if (c === '\\') { const n = this.s[this.i++]; if (n !== '\\' && n !== "'") throw new ParseError('bad escape'); out += n; continue; }
        if (c === "'") return out;
        out += c;
      }
    }
    if (this.s.startsWith('null', this.i)) { this.i += 4; return null; }
    const m = /^-?\d+(\.\d+)?(?![\w.])/.exec(this.s.slice(this.i));
    if (!m) throw new ParseError(`not a value at ${this.i}: ${this.s.slice(this.i, this.i + 12)}`);
    this.i += m[0].length;
    return Number(m[0]);
  }
  props(): Record<string, Value> {
    const out: Record<string, Value> = {};
    this.eat('{');
    if (this.tryEat('}')) return out;
    do { const k = this.ident(); this.eat(':'); out[k] = this.value(); } while (this.tryEat(','));
    this.eat('}');
    return out;
  }
  pattern(): { label: string; props: Record<string, Value> } {
    this.eat('('); this.ws(); if (this.s[this.i] !== ':') this.ident(); this.eat(':'); const label = this.ident();
    this.ws();
    const props = this.s[this.i] === '{' ? this.props() : {};
    this.eat(')');
    return { label, props };
  }
  end() { this.ws(); if (this.i !== this.s.length) throw new ParseError(`unexpected text at ${this.i}`); }
}

const matches = (n: Node, label: string, p: Record<string, Value>) => n.label === label && Object.entries(p).every(([k, v]) => n.props[k] === v);

export class FakeMemnet {
  readonly sessions = new Map<string, Session>();
  persist = true;
  /** every command received, for assertions */
  readonly calls: { args: string[]; stdin?: string }[] = [];
  /** fail the next command whose args satisfy the predicate, with this stderr */
  private failures: { when: (args: string[], stdin?: string) => boolean; stderr: string }[] = [];

  failNext(when: (args: string[], stdin?: string) => boolean, stderr: string) {
    this.failures.push({ when, stderr });
  }

  run(args: string[], stdin?: string): Reply {
    this.calls.push({ args, stdin });
    const f = this.failures.findIndex((x) => x.when(args, stdin));
    if (f >= 0) return fail(this.failures.splice(f, 1)[0].stderr);
    const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
    const session = () => { const s = this.sessions.get(opt('--session') ?? ''); if (!s) throw fail('error: session_not_found'); return s; };
    try {
      const cmd = args.slice(0, 2).join(' ');
      if (cmd === 'session open') return this.open(stdin ?? '', Number(opt('--ttl')));
      if (args[0] === 'mutate') return this.mutate(session(), stdin ?? '', args.includes('--durable'));
      if (cmd === 'query gql_read') return this.read(session(), (stdin ?? '').trim());
      if (cmd === 'session limits') return ok(`@STAT: rows|${session().nodes.length}\n`);
      return fail(`error: unknown command ${args.join(' ')}`);
    } catch (e) {
      if ((e as Reply).exit !== undefined) return e as Reply;
      throw e;
    }
  }

  private open(stdin: string, ttl: number): Reply {
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) return fail('error: bad_ttl');
    const schema = new Map<string, string[]>();
    for (const line of stdin.split('\n').filter((l) => l.trim())) {
      const m = /^SCHEMA ([A-Z]+) ; fields=([a-z0-9_ ]+)$/.exec(line);
      if (!m) return fail(`error: parse_error in map line ${line}`);
      schema.set(m[1], m[2].split(' '));
    }
    let sid: string;
    do sid = `mn_${randomBytes(4).toString('hex')}`; while (this.sessions.has(sid));
    this.sessions.set(sid, { schema, nodes: [] });
    return ok('', `MEMNET_SESSION=${sid}\n`);
  }

  private checkFields(s: Session, label: string, keys: string[]) {
    const fields = s.schema.get(label);
    if (!fields) throw new ParseError(`unknown label ${label}`);
    for (const k of keys) if (!fields.includes(k)) throw new ParseError(`unknown field ${label}.${k}`);
  }

  private mutate(s: Session, stdin: string, durable: boolean): Reply {
    if (durable && !this.persist) return fail('error: durable_unavailable|persist_off');
    const before = s.nodes;
    const nodes = before.map((n) => ({ label: n.label, props: { ...n.props } }));
    try {
      for (const line of stdin.split('\n').filter((l) => l.trim())) {
        const r = new Reader(line);
        if (r.tryEat('CREATE')) {
          const p = r.pattern();
          r.end();
          this.checkFields(s, p.label, Object.keys(p.props));
          nodes.push({ label: p.label, props: p.props });
        } else {
          r.eat('MATCH');
          const p = r.pattern();
          this.checkFields(s, p.label, Object.keys(p.props));
          r.eat('SET');
          const sets: [string, Value][] = [];
          do { r.ident(); r.eat('.'); const k = r.ident(); r.eat('='); sets.push([k, r.value()]); } while (r.tryEat(','));
          r.end();
          this.checkFields(s, p.label, sets.map(([k]) => k));
          // a MATCH sees only nodes that existed before the batch
          const hit = nodes.slice(0, before.length).filter((n) => matches(n, p.label, p.props));
          if (!hit.length) return fail(`error: no_match for ${p.label}`);
          for (const n of hit) for (const [k, v] of sets) n.props[k] = v;
        }
      }
    } catch (e) {
      if (e instanceof ParseError) return fail(`error: parse_error ${e.message}`);
      throw e;
    }
    s.nodes = nodes;
    return ok(durable ? '@ACK durable\n' : '@ACK\n');
  }

  private read(s: Session, q: string): Reply {
    try {
      const r = new Reader(q);
      r.eat('MATCH');
      const p = r.pattern();
      let where: [string, number] | undefined;
      if (r.tryEat('WHERE')) { r.ident(); r.eat('.'); const k = r.ident(); r.eat('>'); const v = r.value(); if (typeof v !== 'number') throw new ParseError('WHERE needs a number'); where = [k, v]; }
      r.eat('RETURN');
      const fields: string[] = [];
      do { r.ident(); r.eat('.'); fields.push(r.ident()); } while (r.tryEat(','));
      r.eat('ORDER BY'); r.ident(); r.eat('.'); const order = r.ident();
      r.eat('LIMIT'); const limit = r.value();
      r.end();
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500) return fail('error: parse_error LIMIT must be 1 to 500');
      this.checkFields(s, p.label, [...Object.keys(p.props), order, ...fields, ...(where ? [where[0]] : [])]);
      const rows = s.nodes
        .filter((n) => matches(n, p.label, p.props) && (!where || (typeof n.props[where[0]] === 'number' && (n.props[where[0]] as number) > where[1])))
        .sort((a, b) => (a.props[order] as number) - (b.props[order] as number))
        .slice(0, limit)
        .map((n) => Object.fromEntries(fields.map((f) => [`n.${f}`, n.props[f] ?? null])));
      return ok(JSON.stringify({ rows }) + '\n');
    } catch (e) {
      if (e instanceof ParseError) return fail(`error: parse_error ${e.message}`);
      throw e;
    }
  }
}

/** The fake product gateway: one JSON line per request and reply, a bearer credential, `serve` and `admin` refused. */
export class FakeGateway {
  readonly server: net.Server;
  readonly memnet = new FakeMemnet();
  readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(readonly credential: string) {
    this.server = net.createServer((sock) => {
      this.sockets.add(sock);
      sock.on('close', () => this.sockets.delete(sock));
      sock.setEncoding('utf8');
      let buf = '';
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          sock.write(JSON.stringify(this.handle(line)) + '\n');
        }
      });
      sock.on('error', () => undefined);
    });
  }

  private handle(line: string): object {
    let req: any;
    try { req = JSON.parse(line); } catch { return { id: 0, error: 'bad_request' }; }
    if (req.auth !== `Bearer ${this.credential}`) return { id: req.id, error: 'unauthorized' };
    if (!Array.isArray(req.args) || req.args.some((a: unknown) => typeof a !== 'string')) return { id: req.id, error: 'bad_request' };
    if (['serve', 'admin'].includes(req.args[0])) return { id: req.id, error: 'forbidden_command' };
    return { id: req.id, ...this.memnet.run(req.args, req.stdin) };
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this;
  }

  /** drop every open connection (a network blip) */
  dropConnections() {
    for (const s of this.sockets) s.destroy();
  }

  async stop(): Promise<void> {
    this.dropConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}
