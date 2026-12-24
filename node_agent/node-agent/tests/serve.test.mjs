// Tests for the entry itself: the lines it prints, what NODE_AGENT_NODES can and cannot do, and the
// stop rule that makes it usable as a container command.
//
// The stop rule is the one that already bit this repo once: an entry that treats end of stdin as
// "stop" ends the moment a container starts it detached, because /dev/null reads as EOF at once. The
// entry is started here with stdin ignored (which is /dev/null) and must stay up.
//
// Every child gets a throwaway NODE_AGENT_HOME: the tests must never write into the real ~/.node_agent.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { line, portOf, start, stateDir, tenant } from './entry.mjs';
import { TOKEN, connectProbe, userTenantOf } from './probe.mjs';

const API_TOKEN = (() => {
  const tenant = userTenantOf(TOKEN);
  const signature = createHmac('sha256', TOKEN).update(`api-server:${tenant}`).digest('base64url');
  return `${tenant}.${signature}`;
})();

/** One loopback port nobody is listening on, for tests that cannot use port 0. */
async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// The deployment set this entry starts when NODE_AGENT_NODES says nothing: the whole set of
// companions beside the core, search first and the page last (serve.ts carries the same list). The
// home set: the reader's connect page is inside introduce, so there is no standalone userpage module
// for this entry to know.
const DEFAULT_NODES =
  'history, agent, system, webui, provider, api-server, notes, files, todo, timer, search, introduce, nodes';

test('the default is the whole set, and it survives /dev/null on stdin', async (t) => {
  const entry = tenant(t);

  const busLine = await line(entry, 'bus: ');
  assert.ok(portOf(busLine) > 0, busLine);
  assert.equal(await line(entry, 'nodes: '), `nodes: ${DEFAULT_NODES}`);

  // The regression: EOF on stdin must not be read as "stop".
  await delay(500);
  assert.equal(entry.child.exitCode, null, 'the entry stopped on EOF from /dev/null');

  // The default door answers, and it is the only address the entry advertises.
  const door = (await line(entry, 'proxy: ')).slice('proxy: '.length);
  assert.equal(await line(entry, 'connect: '), `connect: ${door}`);
  assert.equal((await fetch(door)).status, 200);

  const stopped = once(entry.child, 'exit');
  entry.child.kill('SIGTERM');
  assert.equal((await stopped)[0], 0);
});

test('a non-loopback --url without a token exits before any node starts', async (t) => {
  const entry = start({}, ['--url', 'ws://0.0.0.0:0']);
  const [code] = await once(entry.child, 'exit');
  assert.equal(code, 1);
  assert.match(entry.errors.join(''), /NODE_AGENT_ACCESS_TOKEN/);
  assert.equal(
    entry.lines.some((line) => line.startsWith('nodes: ')),
    false,
    'it printed a running stack without a door',
  );
});

test('--url binds the proxy, not the bus', async (t) => {
  const proxyPort = await freePort();
  const entry = tenant(t, { NODE_AGENT_PROXY_PORT: '9' }, ['--url', `ws://127.0.0.1:${proxyPort}`]);

  assert.equal(await line(entry, 'proxy: '), `proxy: http://127.0.0.1:${proxyPort}`);
  assert.notEqual(portOf(await line(entry, 'bus: ')), proxyPort);
  await line(entry, 'Ready to connect');
  assert.equal((await fetch(`http://127.0.0.1:${proxyPort}`)).status, 200);
});

test('the door routes /v1 and /health to api_server', async (t) => {
  const entry = tenant(t);
  const door = (await line(entry, 'proxy: ')).slice('proxy: '.length);
  await line(entry, 'Ready to connect');

  const models = await fetch(`${door}/v1/models`, {
    headers: { authorization: `Bearer ${API_TOKEN}` },
  });
  assert.equal(models.status, 200);
  assert.equal((await models.json()).object, 'list');
  assert.equal((await fetch(`${door}/health`)).status, 200);
});

test('NODE_AGENT_NODES= is the core, including the web UI', async (t) => {
  const entry = tenant(t, { NODE_AGENT_NODES: '' });

  assert.equal(await line(entry, 'nodes: '), 'nodes: history, agent, system, webui');
  const door = (await line(entry, 'proxy: ')).slice('proxy: '.length);
  assert.equal((await fetch(door)).status, 200);
});

test('the loaded nodes are really on the bus, not just printed', async (t) => {
  const entry = tenant(t);
  const port = portOf(await line(entry, 'bus: '));
  await line(entry, 'nodes: ');

  const probe = await connectProbe(port);
  t.after(() => probe.close());
  const tools = await probe.tools();
  for (const tool of [
    'history.list',
    'agent.chat',
    'system.settings',
    'provider.providers',
    'nodes.list',
    'nodes.list-nodes',
    'nodes.read-dev-doc',
  ])
    assert.ok(tools.includes(tool), `${tool} missing from ${tools.join(' ')}`);

  // A capability on each end of the stack answers: the settings the user owns, and the agent that
  // holds the conversation. (`provider.providers` is the model's own row and names one caller, so a
  // probe outside the stack is refused it -- which is why the list above checks it is published.)
  const language = await probe.call('system.language', {});
  assert.equal(language.ok, true, JSON.stringify(language));
  assert.equal(typeof language.value, 'string');
  const status = await probe.call('agent.status', {});
  assert.equal(status.ok, true, JSON.stringify(status));
  const nodes = await probe.call('nodes.list-nodes', {});
  assert.equal(nodes.ok, true, JSON.stringify(nodes));
  const guide = await probe.call('nodes.read-dev-doc', {});
  assert.equal(guide.ok, true, JSON.stringify(guide));
});

// A module that cannot be loaded must be one line and exit 1: a typo must not quietly hand a
// deployment a stack without that node.
test('a NODE_AGENT_NODES that cannot be loaded is one line and exit 1', async () => {
  // A spec names a module and nothing else; an item with no module in it is refused.
  const malformed = start({ NODE_AGENT_NODES: 'node-agent-notes, ,' });
  assert.equal((await once(malformed.child, 'exit'))[0], 1);
  assert.match(malformed.errors.join(''), /names no module/);
  assert.deepEqual(malformed.lines, [], 'it printed a boot line as if it had started');

  // A module that is not installed: still one line, still exit 1.
  const missing = start({ NODE_AGENT_NODES: 'node-agent-does-not-exist:Nope' });
  assert.equal((await once(missing.child, 'exit'))[0], 1);
  assert.match(missing.errors.join(''), /node-agent-does-not-exist/);
  assert.equal(
    missing.lines.some((line) => line.startsWith('nodes: ')),
    false,
    'it printed the completed-stack banner after a startup failure',
  );
});

test("this entry does not know a standalone reader's page", async () => {
  const source = readFileSync(new URL('../src/serve.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /userpage/i, 'the connect page lives inside introduce now');

  const page = start({ NODE_AGENT_NODES: 'userpage' });
  assert.equal((await once(page.child, 'exit'))[0], 1);
  assert.match(page.errors.join(''), /userpage/);
  // The bus comes up before the first node is resolved, so that one line is expected; what must not
  // appear is a stack claiming it started, or a page it does not know.
  assert.deepEqual(
    page.lines.filter(
      (one) =>
        !one.startsWith('bus: ') &&
        !one.startsWith('runtime api: ') &&
        !one.startsWith('runtime: '),
    ),
    [],
    'nothing was started, let alone a page',
  );
});

test('--runtime-port serves the runtime API with its own token', async (t) => {
  const entry = tenant(t, { NODE_AGENT_NODES: '' }, [
    '--runtime-port',
    '0',
    '--runtime-token',
    'runtime-secret',
  ]);
  await line(entry, 'Ready to connect');
  const url = (await line(entry, 'runtime: ')).slice('runtime: '.length);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const refused = await fetch(`${url}/whoami`);
  assert.equal(refused.status, 401);
  const allowed = await fetch(`${url}/whoami`, {
    headers: { authorization: 'Bearer runtime-secret' },
  });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), { ok: true, service: 'runtime' });

  const stopped = once(entry.child, 'exit');
  entry.child.kill('SIGTERM');
  assert.equal((await stopped)[0], 0);
});

test('--runtime-port without a token is refused before the bus starts', async () => {
  const entry = start({ NODE_AGENT_NODES: '' }, ['--runtime-port', '0']);
  const [code] = await once(entry.child, 'exit');
  assert.equal(code, 2);
  assert.match(entry.errors.join(''), /runtime API needs --runtime-token/);
});

test('introduce prints the proxy /bus', async (t) => {
  const pagePort = await freePort();
  const entry = start({
    NODE_AGENT_HOME: join(stateDir(t), 'fixed-page'),
    NODE_AGENT_WEBUI_PORT: String(pagePort),
    NODE_AGENT_PROXY_PORT: '0',
  });
  t.after(() => entry.child.kill('SIGKILL'));

  const door = (await line(entry, 'proxy: ')).slice('proxy: '.length);
  const busUrl = (await line(entry, 'proxy bus: ')).slice('proxy bus: '.length);
  assert.match(busUrl, /^ws:\/\/127\.0\.0\.1:\d+\/bus$/);
  await line(entry, 'Ready to connect');

  const response = await fetch(`${door}/panel/introduce`);
  assert.equal(response.status, 200);
  assert.match(
    await response.text(),
    new RegExp(`NODE_AGENT_BUS_URL="${busUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
  );
});

// The runtime's startup recovery is the runtime's own call: `nodes.restore` stays `expose: false`,
// reached on the runtime's super connection, so a stack honours it at startup and no sibling can.
test('the startup restore reaches nodes as the runtime, not to anyone else', async (t) => {
  const entry = tenant(t);
  const port = portOf(await line(entry, 'bus: '));
  await line(entry, 'user: ');
  await delay(200);
  assert.ok(
    !entry.errors.join('').includes('startup recovery failed'),
    `the startup restore was refused: ${entry.errors.join('')}`,
  );

  const probe = await connectProbe(port);
  t.after(() => probe.close());
  const refused = await probe.call('nodes.restore', {});
  assert.equal(refused.ok, false, 'an ordinary caller reached the runtime hook');
  assert.match(String(refused.error), /permission denied/);
  const listed = await probe.call('nodes.list-nodes', {});
  assert.equal(listed.ok, true, JSON.stringify(listed));
});
