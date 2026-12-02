// The multi-user door: the `/user` index, `/user/<id>` selection, the cookie that remembers it, and
// the fail-closed rules around all three — an unknown user is a 404 and never reaches the upstream.
// The base proxy's own tests live in proxy.test.mjs; this file only adds what the subclass decides.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { COOKIE_NAME } from '../dist/proxy.js';
import { USER_COOKIE_NAME, startMultiUserProxy } from '../dist/proxy_multi_user.js';
import { fakeStack, setCookie, text } from './fake_stack.mjs';

const TOKEN = 'test-access-token-0123456789abcdef';
const DIGEST = createHash('sha256').update(TOKEN).digest('hex');
const COOKIE = `${COOKIE_NAME}=${DIGEST}`;

/** One upstream plus one multi-user door, torn down with the test. */
async function door(t, options = {}) {
  const stack = await fakeStack();
  const proxy = await startMultiUserProxy({
    token: TOKEN,
    upstream: stack.url,
    port: 0,
    ...options,
  });
  t.after(async () => {
    await proxy.close();
    await stack.stop();
  });
  return { stack, proxy, base: proxy.url };
}

test('/user lists the runtime users', async (t) => {
  const { base } = await door(t, { users: () => ['alice', 'bob'] });
  const answer = await fetch(`${base}/user`, { headers: { cookie: COOKIE } });
  assert.equal(answer.status, 200);
  const page = await answer.text();
  assert.match(page, /href="\/user\/alice\/"/);
  assert.match(page, /href="\/user\/bob\/"/);
});

test('a /user/<id> path selects that user and remembers it in a cookie', async (t) => {
  const { base } = await door(t, {
    user: 'tenant-default',
    userSecret: 'door-secret',
    tenant: (user) => `tenant-${user}`,
  });

  const answer = await fetch(`${base}/user/alice/?x=1`, { headers: { cookie: COOKIE } });
  assert.equal(answer.status, 200);
  const forwarded = JSON.parse(await answer.text());
  assert.equal(forwarded.path, '/?x=1', 'the user prefix is stripped');
  assert.equal(forwarded.headers['x-serve-user'], 'tenant-alice');
  assert.equal(
    forwarded.headers['x-serve-signature'],
    createHmac('sha256', 'door-secret').update('tenant-alice').digest('hex'),
  );
  assert.match(setCookie(answer), new RegExp(`${USER_COOKIE_NAME}=alice`));

  const remembered = await fetch(`${base}/page`, {
    headers: { cookie: `${COOKIE}; ${USER_COOKIE_NAME}=alice` },
  });
  const again = JSON.parse(await remembered.text());
  assert.equal(again.path, '/page');
  assert.equal(again.headers['x-serve-user'], 'tenant-alice');
});

test('a bare /user/<id> opens that user', async (t) => {
  const { base } = await door(t, {
    user: 'tenant-default',
    userSecret: 'door-secret',
    tenant: (user) => `tenant-${user}`,
  });

  const answer = await fetch(`${base}/user/bob`, { headers: { cookie: COOKIE } });
  const forwarded = JSON.parse(await answer.text());
  assert.equal(forwarded.path, '/');
  assert.equal(forwarded.headers['x-serve-user'], 'tenant-bob');
});

test('a root route is never mistaken for a user path', async (t) => {
  const { base } = await door(t, {
    user: 'tenant-default',
    userSecret: 'door-secret',
    tenant: (user) => `tenant-${user}`,
  });

  const answer = await fetch(`${base}/panel/agent`, { headers: { cookie: COOKIE } });
  const forwarded = JSON.parse(await answer.text());
  assert.equal(forwarded.path, '/panel/agent');
  assert.equal(forwarded.headers['x-serve-user'], 'tenant-default');

  const nested = await fetch(`${base}/user/alice/panel/agent`, { headers: { cookie: COOKIE } });
  const deeper = JSON.parse(await nested.text());
  assert.equal(deeper.path, '/user/alice/panel/agent', 'only the user root is selected');
  assert.equal(deeper.headers['x-serve-user'], 'tenant-default');
});

test('an unknown /user/<id> is refused and never forwarded', async (t) => {
  const { base, stack } = await door(t, {
    user: 'tenant-default',
    userSecret: 'door-secret',
    tenant: (user) => {
      throw new Error(`no such user: ${user}`);
    },
  });

  const answer = await fetch(`${base}/user/nobody/`, { headers: { cookie: COOKIE } });
  assert.equal(answer.status, 404);
  await text(answer);
  assert.deepEqual(stack.seen, [], 'a rejected user reached the stack');
});

/** A raw socket, for the upgrade and absolute-URI cases. */
async function rawSocket(proxy) {
  const socket = connect(proxy.port, proxy.bind);
  await once(socket, 'connect');
  const chunks = [];
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => chunks.push(chunk));
  return {
    socket,
    seen: () => chunks.join(''),
    send: (text) => socket.write(text),
    async until(test) {
      const until = Date.now() + 5_000;
      while (Date.now() < until) {
        if (test(chunks.join(''))) return chunks.join('');
        await delay(10);
      }
      throw new Error(`never matched; got ${JSON.stringify(chunks.join(''))}`);
    },
  };
}

test('an unknown user cookie is a 404, never the default identity', async (t) => {
  const { base, stack } = await door(t, {
    user: 'tenant-default',
    userSecret: 'door-secret',
    tenant: (user) => {
      throw new Error(`no such user: ${user}`);
    },
  });

  const answer = await fetch(`${base}/page`, {
    headers: { cookie: `${COOKIE}; ${USER_COOKIE_NAME}=nobody` },
    redirect: 'manual',
  });
  assert.equal(answer.status, 404, 'a stale user cookie fell back to the default identity');
  await text(answer);
  assert.deepEqual(stack.seen, [], 'a stale user cookie reached the stack');
});

test('the api paths follow the user cookie too, and refuse an unknown one', async (t) => {
  const stack = await fakeStack();
  const api = await fakeStack();
  const proxy = await startMultiUserProxy({
    token: TOKEN,
    upstream: stack.url,
    api: api.url,
    port: 0,
    user: 'tenant-default',
    userSecret: 'door-secret',
    tenant: (user) => {
      if (user !== 'alice') throw new Error(`no such user: ${user}`);
      return `tenant-${user}`;
    },
  });
  t.after(async () => {
    await proxy.close();
    await stack.stop();
    await api.stop();
  });

  const answer = await fetch(`${proxy.url}/v1/models`, {
    headers: { cookie: `${COOKIE}; ${USER_COOKIE_NAME}=alice` },
  });
  assert.equal(answer.status, 200);
  assert.equal(JSON.parse(await text(answer)).headers['x-serve-user'], 'tenant-alice');
  assert.deepEqual(stack.seen, [], 'the page upstream received an API request');

  const refused = await fetch(`${proxy.url}/v1/models`, {
    headers: { cookie: `${COOKIE}; ${USER_COOKIE_NAME}=nobody` },
    redirect: 'manual',
  });
  assert.equal(refused.status, 404, 'an unknown user reached the api upstream');
  await text(refused);
  assert.equal(api.seen.length, 1, 'a refused API request was forwarded anyway');
});

test('a /user/<id> upgrade is rewritten to the page root', async (t) => {
  const { proxy, stack } = await door(t, {
    user: 'tenant-default',
    userSecret: 'door-secret',
    tenant: (user) => `tenant-${user}`,
  });

  const socket = await rawSocket(proxy);
  socket.send(
    'GET /user/alice/?x=1 HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\n' +
      `cookie: ${COOKIE}\r\n\r\n`,
  );
  assert.match(await socket.until((all) => all.includes('\r\n\r\n')), /^HTTP\/1\.1 101/);
  socket.socket.destroy();

  assert.equal(stack.seen.length, 1, 'the upgrade was not forwarded exactly once');
  assert.equal(stack.seen[0].url, '/?x=1', 'the user prefix was not stripped from the upgrade');
});
