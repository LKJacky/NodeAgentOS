// What a node this one starts joins as.
//
// run-node hands the child the bus credential this `nodes` process holds instead of minting a new
// private token. In the normal stack that credential is the shared bus token
// (`link.token === bus.token`): the child registers in `bus.envelopeNodes` (`scope: 'shared'`), which
// is what lets it use shared services such as `history` through the SDK's Unit persistence. The
// caller's tenant still travels in `NODE_AGENT_TENANT`, so the child's outbound calls land in that
// user's space.
//
// A name is either shared or private, never both: a shared registration holding a name makes a
// private registration of that name fail, and the other way round.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  Bus,
  MemoryHistory,
  NodesNode,
  closeNodesService,
  context,
  tenant,
  token,
  withEnv,
} from './support.ts';
import type { ToolArgs } from '@node-agent/sdk';

/** A project that registers itself with the environment it was started with, then waits: what it
 *  joined as is then visible in the bus's own tables, not in what it prints. */
const PROBE = [
  'const url = process.env.NODE_AGENT_BUS_URL ?? "";',
  'const credential = process.env.NODE_AGENT_TOKEN ?? "";',
  'const name = process.env.NODE_AGENT_NODE_NAME ?? "probe";',
  'const socket = new WebSocket(`${url}?token=${encodeURIComponent(credential)}`);',
  'socket.addEventListener("open", () => {',
  '  socket.send(',
  '    JSON.stringify({',
  '      id: "reg",',
  '      type: "register",',
  '      from: "",',
  '      to: name,',
  '      tenantId: "*",',
  '      deadline: Date.now() + 5000,',
  '      payload: {',
  '        manifest: {',
  '          packageId: name,',
  '          name,',
  '          caps: { ping: { type: "object", properties: {} } },',
  '          desc: "identity probe",',
  '          version: "1.0.0",',
  '          publisher: "probe",',
  '          icon: "<svg/>",',
  '        },',
  '      },',
  '    }),',
  '  );',
  '  console.log("joined " + name);',
  '});',
  'socket.addEventListener("message", (event) => console.log("answer " + String(event.data)));',
  'socket.addEventListener("error", () => console.log("bus error"));',
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

/** A caller's node over one `nodes`, with the bus it is told about in its environment. */
async function probe(
  t: { after: (fn: () => void | Promise<void>) => void },
  who: string,
  credential: string,
): Promise<{ bus: Bus; url: string; node: NodesNode }> {
  const bus = await new Bus(token).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
  const history = new MemoryHistory();
  // `run-node` hands the child the bus the host itself was started with, read from the environment.
  withEnv(t, { NODE_AGENT_BUS_URL: url, NODE_AGENT_TOKEN: credential });
  t.after(() => closeNodesService(who));
  t.after(() => bus.close());
  // `ctx.call(node, cap, args)` is the only door to history; the double is a table in memory.
  const call = async (_node: string, cap: string, args: ToolArgs): Promise<unknown> =>
    await history.call(cap, args);
  const node = new NodesNode(context(who, { call }), { restore: false });
  await node.handle('write', { path: 'probe/src/probe.mjs', content: PROBE });
  await node.handle('run-node', { path: 'probe/src/probe.mjs', name: 'probe', yield_ms: 300 });
  return { bus, url, node };
}

/** Wait until the bus holds what the child was expected to do, or give up. */
async function settled(check: () => boolean, ms = 5_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

/** Register one name from a connection of its own, with the credential that decides its identity.
 *  Used to ask the bus whether a name is still free for another identity. */
async function register(
  url: string,
  credential: string,
  name: string,
): Promise<{ ok: boolean; error?: string }> {
  const socket = new WebSocket(`${url}?token=${encodeURIComponent(credential)}`);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer from the bus')), 5_000);
      socket.addEventListener('open', () => {
        socket.send(
          JSON.stringify({
            id: 'shared',
            type: 'register',
            from: '',
            to: name,
            tenantId: '*',
            deadline: Date.now() + 5_000,
            payload: {
              manifest: {
                packageId: name,
                name,
                caps: { ping: { type: 'object', properties: {} } },
                desc: 'shared copy',
                version: '1.0.0',
                publisher: 'probe',
                icon: '<svg/>',
              },
            },
          }),
        );
      });
      socket.addEventListener('message', (event) => {
        clearTimeout(timer);
        const frame = JSON.parse(String(event.data)) as {
          payload: { ok: boolean; error?: string };
        };
        resolve(frame.payload);
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('the bus refused the connection'));
      });
    });
  } finally {
    socket.close();
  }
}

test('run-node starts a shared node with the bus credential', async (t) => {
  const who = tenant();
  // The stack's normal case: `nodes` itself holds the bus token, so it is a shared node.
  const { bus, node } = await probe(t, who, token);

  assert.equal(
    await settled(() => bus.envelopeNodes.has('probe')),
    true,
    'the node run-node started joins the shared table with the bus credential',
  );
  assert.notEqual(
    bus.privateNodes.get(who)?.has('probe'),
    true,
    'a created node is not a private registration of the calling user',
  );

  await node.handle('kill-node', { name: 'probe' });
  assert.equal(
    await settled(() => !bus.envelopeNodes.has('probe')),
    true,
    'the stopped process releases its shared name',
  );
});

test('a published copy joins with the shared identity after the created node stops', async (t) => {
  const who = tenant();
  const { bus, url, node } = await probe(t, who, token);
  await settled(() => bus.envelopeNodes.has('probe'));

  // The run-node child and the published package both use the shared bus token, so the name must
  // be released before the runtime can start the published copy.
  await node.handle('kill-node', { name: 'probe' });
  assert.equal(
    await settled(() => !bus.envelopeNodes.has('probe')),
    true,
    'the stopped development process leaves the name',
  );

  const published = await register(url, token, 'probe');
  assert.equal(published.ok, true, `the published copy could not join: ${published.error ?? ''}`);
  assert.notEqual(bus.envelopeNodes.get('probe'), undefined, 'and it joined the shared table');
});
