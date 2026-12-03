// The proxy's base class: the gate (cookie or bearer), what it refuses, and what it must not leak
// upstream. One door, one identity — the multi-user subclass has its own file, proxy_multi_user.test.mjs.
//
// Every test starts its own upstream and its own door on port 0, so tests can run in parallel and
// never collide with whatever is on 8080.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { request as sendRequest } from 'node:http';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { COOKIE_NAME, startProxy } from '../dist/proxy.js';
import { fakeStack, setCookie, text } from './fake_stack.mjs';
import { line, start, stateDir } from './entry.mjs';

const TOKEN = 'test-access-token-0123456789abcdef';
const DIGEST = createHash('sha256').update(TOKEN).digest('hex');
const COOKIE = `${COOKIE_NAME}=${DIGEST}`;

/** One upstream plus one door, torn down with the test. */
async function door(t, options = {}) {
  const stack = await fakeStack();
  const proxy = await startProxy({ token: TOKEN, upstream: stack.url, port: 0, ...options });
  t.after(async () => {
    await proxy.close();
    await stack.stop();
  });
  return { stack, proxy, base: proxy.url };
}

/**
 * Send a raw HTTP request through a real socket: some headers the gate must drop (`connection` with
 * extra tokens, `te`) cannot be expressed through fetch.
 */
function rawRequest(proxy, path, headers) {
  return new Promise((resolve, reject) => {
    const request = sendRequest(
      { host: proxy.bind, port: proxy.port, path, method: 'GET', headers },
      (response) => {
        let collected = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (collected += chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode, headers: response.headers, body: collected }),
        );
      },
    );
    request.on('error', reject);
    request.end();
  });
}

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

test('a non-loopback door without a token refuses to start', async () => {
  await assert.rejects(
    startProxy({ upstream: 'http://127.0.0.1:1', bind: '0.0.0.0', port: 0 }),
    /NODE_AGENT_ACCESS_TOKEN/,
  );
});

test('without a cookie the page is a redirect to /login, and a POST is refused', async (t) => {
  const { base, stack } = await door(t);

  const page = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), '/login');
  await text(page);

  const api = await fetch(`${base}/api/status`, { method: 'POST', body: 'x', redirect: 'manual' });
  assert.equal(api.status, 401);
  await text(api);

  const login = await fetch(`${base}/login`);
  assert.equal(login.status, 200);
  assert.match(login.headers.get('content-type') ?? '', /text\/html/);
  assert.match(await text(login), /name="token"/);

  assert.deepEqual(
    stack.seen.map((one) => one.url),
    [],
    'a request without the cookie reached the stack',
  );
});

test('the right token buys a cookie that holds sha256, not the token', async (t) => {
  const { base } = await door(t);

  const wrong = await fetch(`${base}/login`, {
    method: 'POST',
    body: new URLSearchParams({ token: 'not-the-token' }),
    redirect: 'manual',
  });
  assert.equal(wrong.status, 401);
  assert.equal(setCookie(wrong), '', 'a failed login handed out a cookie');
  await text(wrong);

  const good = await fetch(`${base}/login`, {
    method: 'POST',
    body: new URLSearchParams({ token: TOKEN }),
    redirect: 'manual',
  });
  assert.equal(good.status, 303);
  const cookie = setCookie(good);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Max-Age=2592000/);
  assert.doesNotMatch(cookie, /Secure/, 'Secure by default would break plain-HTTP login');
  assert.equal(cookie.split(';')[0], COOKIE, 'the cookie is not sha256(token)');
  assert.doesNotMatch(cookie, new RegExp(TOKEN), 'the token itself ended up in the cookie');
  await text(good);

  // The cookie is what opens the page, and only on this door.
  const opened = await fetch(`${base}/`, { headers: { cookie: COOKIE } });
  assert.equal(opened.status, 200);
  assert.equal(JSON.parse(await text(opened)).path, '/');

  // A cookie with a plausible shape but the wrong hash is still nothing.
  const forged = await fetch(`${base}/`, {
    headers: { cookie: `${COOKIE_NAME}=${'0'.repeat(64)}` },
    redirect: 'manual',
  });
  assert.equal(forged.status, 303);
  await text(forged);
});

test('with TLS in front the cookie is marked Secure', async (t) => {
  const { base } = await door(t, { secure: true });
  const login = await fetch(`${base}/login`, {
    method: 'POST',
    body: new URLSearchParams({ token: TOKEN }),
    redirect: 'manual',
  });
  assert.equal(login.status, 303);
  assert.match(setCookie(login), /; Secure/);
  await text(login);
});

test('a bearer token lets a script in, a wrong one does not', async (t) => {
  const { base } = await door(t);

  const good = await fetch(`${base}/api/me`, {
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(good.status, 200);
  assert.equal(JSON.parse(await text(good)).path, '/api/me');

  const bad = await fetch(`${base}/api/me`, {
    headers: { authorization: 'Bearer definitely-not' },
    redirect: 'manual',
  });
  assert.equal(bad.status, 303);
  await text(bad);
});

test('/healthz needs no cookie and is never proxied', async (t) => {
  const { base, stack } = await door(t);
  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(await text(health), 'ok\n');
  assert.deepEqual(stack.seen, []);
});

test('the door injects its signed tenant and drops a forged one', async (t) => {
  const { base } = await door(t, { user: 'tenant-1', userSecret: 'door-secret' });

  const answer = await fetch(`${base}/`, {
    headers: {
      cookie: COOKIE,
      'x-serve-user': 'forged',
      'x-serve-signature': 'forged',
    },
  });
  const forwarded = JSON.parse(await answer.text()).headers;
  assert.equal(forwarded['x-serve-user'], 'tenant-1');
  assert.equal(
    forwarded['x-serve-signature'],
    createHmac('sha256', 'door-secret').update('tenant-1').digest('hex'),
  );
});

test('the door signs the tenant it injects into api requests', async (t) => {
  const stack = await fakeStack();
  const api = await fakeStack();
  const proxy = await startProxy({
    token: TOKEN,
    upstream: stack.url,
    api: api.url,
    port: 0,
    user: 'tenant-1',
    userSecret: 'door-secret',
  });
  t.after(async () => {
    await proxy.close();
    await stack.stop();
    await api.stop();
  });

  const answer = await fetch(`${proxy.url}/v1/models`, {
    headers: { 'x-serve-user': 'forged', 'x-serve-signature': 'forged' },
  });
  assert.equal(answer.status, 200);
  const forwarded = JSON.parse(await answer.text()).headers;
  assert.equal(forwarded['x-serve-user'], 'tenant-1');
  assert.equal(
    forwarded['x-serve-signature'],
    createHmac('sha256', 'door-secret').update('tenant-1').digest('hex'),
  );
  assert.deepEqual(stack.seen, [], 'the page upstream received an API request');
});

test('the browser cookie and hop-by-hop headers never reach the stack', async (t) => {
  const { proxy, stack } = await door(t);

  const answer = await rawRequest(proxy, '/page', {
    cookie: `${COOKIE_NAME}=${DIGEST}`,
    connection: 'keep-alive, x-hop-by-hop',
    'x-hop-by-hop': 'drop me',
    'x-keep-me': 'yes',
    te: 'trailers',
  });
  assert.equal(answer.status, 200);
  const forwarded = JSON.parse(answer.body).headers;

  assert.equal(forwarded.cookie, undefined, 'the browser cookie was forwarded');
  assert.equal(forwarded['x-hop-by-hop'], undefined, 'a Connection-named header was forwarded');
  assert.doesNotMatch(
    String(forwarded.connection ?? ''),
    /x-hop-by-hop/,
    'a Connection-named header survived in connection',
  );
  assert.equal(forwarded.te, undefined, 'te was forwarded');
  assert.equal(forwarded['x-keep-me'], 'yes', 'an ordinary header was lost');
  assert.equal(forwarded.host, new URL(stack.url).host, 'host was not rewritten');
});

test('/events is piped, not buffered', async (t) => {
  const { proxy } = await door(t);

  const chunks = [];
  const stamps = [];
  await new Promise((resolve, reject) => {
    const request = sendRequest(
      { host: proxy.bind, port: proxy.port, path: '/events', headers: { cookie: COOKIE } },
      (response) => {
        assert.equal(response.statusCode, 200);
        assert.match(response.headers['content-type'] ?? '', /text\/event-stream/);
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          chunks.push(chunk);
          stamps.push(Date.now());
        });
        response.on('end', resolve);
      },
    );
    request.on('error', reject);
    request.end();
  });

  assert.equal(chunks[0], 'data: one\n\n');
  assert.equal(chunks.join(''), 'data: one\n\ndata: two\n\n', 'the stream was mangled');
  assert.ok(
    stamps.length >= 2 && stamps[1] - stamps[0] > 150,
    `the first event waited for the second (${JSON.stringify(stamps)})`,
  );
});

test('/bus upgrades bypass the page gate and carry their own bus token', async (t) => {
  const { proxy, stack } = await door(t);

  const node = await rawSocket(proxy);
  node.send(
    'GET /bus?token=bus-token HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n',
  );
  assert.match(await node.until((all) => all.includes('\r\n\r\n')), /^HTTP\/1\.1 101/);
  node.send('ping');
  assert.match(await node.until((all) => all.includes('ping')), /\r\n\r\nping$/);
  node.socket.destroy();

  const page = await rawSocket(proxy);
  page.send(
    'GET /bus HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\n' +
      'sec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n' +
      `cookie: ${COOKIE}\r\n\r\n`,
  );
  assert.match(await page.until((all) => all.includes('\r\n\r\n')), /^HTTP\/1\.1 101/);
  page.socket.destroy();

  assert.equal(stack.seen.length, 2, 'a /bus upgrade was not forwarded exactly once');
  assert.equal(stack.seen[0].url, '/bus?token=bus-token');
  assert.equal(stack.seen[0].headers.cookie, undefined, 'the node token was not left to the bus');
  assert.equal(stack.seen[1].headers.cookie, undefined, 'the page cookie was forwarded upstream');
});

test('/bus goes to the bus upstream, not the page upstream', async (t) => {
  const stack = await fakeStack();
  const bus = await fakeStack();
  const proxy = await startProxy({ token: TOKEN, upstream: stack.url, bus: bus.url, port: 0 });
  t.after(async () => {
    await proxy.close();
    await stack.stop();
    await bus.stop();
  });

  const socket = await rawSocket(proxy);
  socket.send(
    'GET /bus HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\n' +
      `cookie: ${COOKIE}\r\n\r\n`,
  );
  assert.match(await socket.until((all) => all.includes('\r\n\r\n')), /^HTTP\/1\.1 101/);
  socket.socket.destroy();

  assert.deepEqual(stack.seen, [], 'the page upstream received a /bus upgrade');
  assert.equal(bus.seen.length, 1, 'the bus upstream did not receive the upgrade');
  assert.equal(bus.seen[0].url, '/bus');
});

test('the upstream is fixed: an absolute request line is refused', async (t) => {
  const { proxy, stack } = await door(t);

  const answer = await rawSocket(proxy);
  answer.send(`GET http://example.com/ HTTP/1.1\r\nhost: example.com\r\ncookie: ${COOKIE}\r\n\r\n`);
  assert.match(await answer.until((all) => all.includes('\r\n\r\n')), /^HTTP\/1\.1 400/);
  answer.socket.destroy();
  assert.deepEqual(stack.seen, [], 'an absolute-form request was proxied somewhere');
});

// The wiring, not the code: serve.ts starts the door even without a token, so there is one origin
// for the page and `/bus`; a token only adds the login in front of it.
test('the entry opens the door by default and gates it when a token is set', async (t) => {
  const closed = start({ NODE_AGENT_HOME: join(stateDir(t), 'closed') });
  t.after(() => closed.child.kill('SIGKILL'));
  const openDoor = (await line(closed, 'proxy: ')).slice('proxy: '.length);
  await line(closed, 'Ready to connect');
  assert.equal((await fetch(openDoor)).status, 200);

  const opened = start({
    NODE_AGENT_HOME: join(stateDir(t), 'opened'),
    NODE_AGENT_ACCESS_TOKEN: 'entry-access-token',
    NODE_AGENT_PROXY_PORT: '0',
  });
  t.after(() => opened.child.kill('SIGKILL'));
  const door = (await line(opened, 'proxy: ')).slice('proxy: '.length);
  await line(opened, 'Ready to connect');

  // The page behind the door is the stack's page: closed until the login, open after it.
  const before = await fetch(door, { redirect: 'manual' });
  assert.equal(before.status, 303);
  assert.equal(before.headers.get('location'), '/login');
  await text(before);

  const login = await fetch(`${door}/login`, {
    method: 'POST',
    body: new URLSearchParams({ token: 'entry-access-token' }),
    redirect: 'manual',
  });
  assert.equal(login.status, 303);
  const cookie = setCookie(login);
  const after = await fetch(door, { headers: { cookie: cookie.split(';')[0] } });
  assert.equal(after.status, 200);
  assert.match(await text(after), /<html/i);
});
