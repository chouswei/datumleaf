// Issue #93: a MemNet command whose connection is reset before the front desk answers is sent once more, on a new
// connection. A timeout, or a connection that fails after the desk has started to answer, is not sent again.
// The desks here are bare loopback HTTP servers. Fake data only.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpGatewayTransport } from '../src/memnet/index.js';

const CRED = 'fake-product-credential-1234';
const OK = JSON.stringify({ exit_code: 0, stdout: 'ok\n', stderr: '' });

type Step = 'reset' | 'ok' | 'stall' | 'cut-mid-reply';

/** A desk that answers its n-th request by `steps[n]` (the last step repeats), and counts the requests it read. */
async function desk(steps: Step[]) {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      const step = steps[Math.min(bodies.length - 1, steps.length - 1)];
      if (step === 'reset') return req.socket.resetAndDestroy();
      if (step === 'stall') return;
      if (step === 'cut-mid-reply') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 100 });
        res.write('{"exit_code":0,');
        setTimeout(() => req.socket.resetAndDestroy(), 20);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(OK);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    server,
    bodies,
    port: (server.address() as AddressInfo).port,
    stop: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('a command whose connection is reset (#93)', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });
  const open = async (steps: Step[], timeoutMs = 2000) => {
    const d = await desk(steps);
    const t = new HttpGatewayTransport({ host: '127.0.0.1', port: d.port, credential: CRED, timeoutMs });
    cleanups.push(async () => {
      await t.close();
      await d.stop();
    });
    return { d, t };
  };

  it('is sent once more, with the same body, and the second answer is returned', async () => {
    const { d, t } = await open(['reset', 'ok']);
    const reply = await t.call(['mutate', '--durable', '--session', 'mn_00000001'], 'stdin-text');
    expect(reply).toEqual({ exit: 0, stdout: 'ok\n', stderr: '' });
    expect(d.bodies).toHaveLength(2);
    expect(d.bodies[1]).toBe(d.bodies[0]);
    expect(JSON.parse(d.bodies[0])).toEqual({ args: ['mutate', '--durable', '--session', 'mn_00000001'], stdin: 'stdin-text' });
  });

  it('is sent at most twice: a second reset is reported as unreachable, saying it was sent twice', async () => {
    const { d, t } = await open(['reset']);
    const err = await t.call(['mutate', '--durable']).catch((e) => e);
    expect(err).toMatchObject({ code: 'unreachable' });
    expect(err.message).toMatch(/sent twice/);
    expect(err.message).not.toContain(CRED);
    expect(d.bodies).toHaveLength(2);
  });

  it('is not sent again after a timeout', async () => {
    const { d, t } = await open(['stall'], 150);
    await expect(t.call(['mutate', '--durable'])).rejects.toMatchObject({ code: 'timeout' });
    await new Promise((r) => setTimeout(r, 100));
    expect(d.bodies).toHaveLength(1);
  });

  it('is not sent again when the connection fails after the desk started to answer', async () => {
    const { d, t } = await open(['cut-mid-reply', 'ok']);
    await expect(t.call(['mutate', '--durable'])).rejects.toMatchObject({ code: 'unreachable' });
    await new Promise((r) => setTimeout(r, 100));
    expect(d.bodies).toHaveLength(1);
  });

  it('is not sent again to a desk that is not there at all', async () => {
    const { d, t } = await open(['ok']);
    await d.stop();
    await expect(t.call(['mutate', '--durable'])).rejects.toMatchObject({ code: 'unreachable' });
  });
});
