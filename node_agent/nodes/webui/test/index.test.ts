import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { rasterize } from '../../../scripts/png-icons.mjs';
import { WebuiNode } from '../src/index.ts';

class Response {
  status = 0;
  headers: Record<string, string> = {};
  body = '';
  writableLength = 0;
  writableEnded = false;
  destroyed = false;
  close?: () => void;

  writeHead(status: number, headers: Record<string, string> = {}): this {
    this.status = status;
    this.headers = headers;
    return this;
  }

  write(chunk: string): boolean {
    this.body += chunk;
    return true;
  }

  end(chunk = ''): this {
    this.body += chunk;
    this.writableEnded = true;
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    this.close?.();
    return this;
  }

  on(event: string, listener: () => void): this {
    if (event === 'close') this.close = listener;
    return this;
  }
}

class TestWebuiNode extends WebuiNode {
  readonly topics: string[] = [];

  override async audience(
    _tenantId: string,
    node: string,
    topic: string,
  ): Promise<Set<ServerResponse>> {
    this.topics.push(`${node}.${topic}`);
    return new Set<ServerResponse>();
  }
}

/** A stand-in for the bus directory, so `panels()` can be read without a bus: what each node says
 *  about its own page is exactly what the handshake puts here. */
class DirectoryWebuiNode extends WebuiNode {
  override async dir(_tenantId: string): ReturnType<WebuiNode['dir']> {
    return [
      {
        tool: 'agent.ui',
        node: 'agent',
        desc: 'the node description',
        parameters: {
          description: 'Talk to the agent',
          presence: 'state',
          icon: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M4 4h9"/></svg>',
        },
      },
      { tool: 'agent.chat', node: 'agent', desc: 'a capability, not a page', parameters: {} },
      // A page that still asks for a column gets none: which column a page is in is the shell's
      // business now, and `slot` is not read (the row below has no `slot` key at all).
      {
        tool: 'todo.ui',
        node: 'todo',
        desc: 'Today card with free text',
        parameters: { slot: 'left' },
      },
      {
        tool: 'notes.ui',
        node: 'notes',
        desc: 'Documents with tags',
        // Not a string, so not a drawing: the shell would have nothing to put in the tab.
        parameters: { icon: 42 },
      },
    ];
  }
}

const response = (): [Response, ServerResponse] => {
  const fake = new Response();
  return [fake, fake as unknown as ServerResponse];
};

test('panels hands the shell what each page asked for, and drops a drawing that is not a string', async () => {
  const panels = await new DirectoryWebuiNode().panels('t');

  assert.deepEqual(panels, [
    {
      node: 'agent',
      desc: 'Talk to the agent',
      presence: 'state',
      icon: '<svg xmlns="http://www.w3.org/2000/svg"><path d="M4 4h9"/></svg>',
    },
    // A page whose schema says nothing gets the tab and the node's own description, and no drawing:
    // nothing has to be declared for a node to be shown.
    {
      node: 'todo',
      desc: 'Today card with free text',
      presence: undefined,
      icon: undefined,
    },
    // A drawing that is not even a string never reaches the page: the tab shows its name alone.
    {
      node: 'notes',
      desc: 'Documents with tags',
      presence: undefined,
      icon: undefined,
    },
  ]);
});

test('events accepts a safe node and topic pair', async () => {
  const webui = new TestWebuiNode();
  const [fake, res] = response();

  await webui.onEvents('t', new URLSearchParams('node=mindmap&topic=view'), res);
  fake.close?.();

  assert.equal(fake.status, 200);
  assert.deepEqual(webui.topics, ['mindmap.view']);
  assert.match(fake.body, /^: connected/);
});

test('events multiplexes topics without crossing tenant or publisher boundaries and cleans up on close', async () => {
  const subscriptions: string[] = [];
  const webui = new WebuiNode({
    async subscribe(topic: string, tenant: string, node: string) {
      subscriptions.push(`${tenant}:${node}:${topic}`);
    },
  } as never);
  const [fake, res] = response();
  await webui.onEvents(
    't',
    new URLSearchParams('node=agent&topic=agent&topic=agent.helper&topic=agent'),
    res,
  );
  try {
    assert.equal(fake.status, 200);
    assert.deepEqual(subscriptions, ['t:agent:agent', 't:agent:agent.helper']);
    webui.onEvent('other', 'agent', 'agent', 'other tenant', 'agent');
    webui.onEvent('t', 'other', 'agent', 'other publisher', 'other');
    webui.onEvent('t', 'agent', 'agent.unknown', 'unsubscribed', 'agent');
    assert.equal(fake.body, ': connected\n\n');
    webui.onEvent('t', 'agent', 'agent', 'main update', 'agent');
    webui.onEvent('t', 'agent', 'agent.helper', 'helper update', 'agent');
    const events = fake.body
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
    assert.deepEqual(
      events.map(({ topic, value }) => ({ topic, value })),
      [
        { topic: 'agent', value: 'main update' },
        { topic: 'agent.helper', value: 'helper update' },
      ],
    );
  } finally {
    fake.close?.();
  }
  assert.ok([...webui.feeds.values()].every((feed) => !feed.has(res)));
});

test('events validates every multiplexed topic before subscribing', async () => {
  const webui = new TestWebuiNode();
  const [fake, res] = response();
  await webui.onEvents('t', new URLSearchParams('node=agent&topic=agent&topic=../bad'), res);
  assert.equal(fake.status, 400);
  assert.deepEqual(webui.topics, []);
});

test('events disconnects a browser whose output buffer stops draining', () => {
  const webui = new WebuiNode();
  const [fake, res] = response();
  fake.writableLength = 1 << 20;
  webui.feeds.set('t\u0000agent\u0000agent', new Set([res]));

  webui.onEvent('t', 'agent', 'agent', { content: 'next token' }, 'agent');

  assert.equal(fake.destroyed, true);
});

test('events rejects malformed topics before subscribing', async () => {
  for (const topic of ['', '.graph', 'mindmap.', 'mindmap..view', 'mindmap/view']) {
    const webui = new TestWebuiNode();
    const [fake, res] = response();

    await webui.onEvents('t', new URLSearchParams({ topic }), res);

    assert.equal(fake.status, 400, topic);
    assert.deepEqual(webui.topics, [], topic);
  }
});

function callRequest(tool: string, panel?: string): IncomingMessage {
  const body = JSON.stringify({ tool, args: {} });
  return {
    headers: panel === undefined ? {} : { 'x-node-agent-panel': panel },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body);
    },
  } as unknown as IncomingMessage;
}

async function scope(server: WebuiNode, tenant: string, node: string) {
  server.panels = async () => [{ node, desc: '', icon: '' }];
  server.panel = async () => '<html></html>';
  const [page, res] = response();
  await server.onPanel(tenant, node, res, 'en', false, true);
  const token = /data-ticket="([^"]+)"/.exec(page.body)?.[1];
  assert.ok(token);
  return `${node}:${token}`;
}

test('a panel ticket authorizes only its exact backend and tenant, including private nodes', async () => {
  const calls: string[] = [];
  const node = new WebuiNode({
    async call(frame: { to: string; payload: { cap: string } }) {
      calls.push(`${frame.to}.${frame.payload.cap}`);
      return { payload: { ok: true } };
    },
  } as never);
  const panel = await scope(node, 'tenant', 'private.notes');
  for (const [tenant, tool, token, status] of [
    ['tenant', 'private.notes.list', panel, 200],
    ['tenant', 'private.notes.extra.list', panel, 403],
    ['tenant', 'notes.list', panel, 403],
    ['tenant', 'store.list', panel, 403],
    ['tenant', 'private.notes.list', undefined, 403],
    ['tenant', 'private.notes.list', panel + 'x', 403],
    ['other', 'private.notes.list', panel, 403],
    ['tenant', 'introduce.status', undefined, 403],
  ] as const) {
    const [result, res] = response();
    await node.onCall(tenant, callRequest(tool, token), res);
    assert.equal(result.status, status);
  }
  assert.deepEqual(calls, ['private.notes.list']);
});
/** A call as the webui hands it to the bus, so a test can read the envelope it built. */
type SentCall = {
  readonly to: string;
  readonly tenantId: string;
  readonly deadline: number;
  readonly payload: { readonly cap: string; readonly args: Record<string, unknown> };
};

/** A bus session that only records: what a page's call looks like on the wire. */
class RecordingBus {
  readonly calls: SentCall[] = [];

  async call(call: SentCall) {
    this.calls.push(call);
    return { payload: { ok: true as const, value: 'answered' } };
  }
}

/** A bus session that behaves like the real one for the question here: a reply that has not come
 *  when the envelope's deadline passes is never waited for — the pending call rejects, in the exact
 *  words the page then shows. */
class DeadlineBus {
  readonly calls: SentCall[] = [];

  async call(call: SentCall) {
    this.calls.push(call);
    await new Promise((ok) => setTimeout(ok, Math.max(1, call.deadline - Date.now())));
    throw new Error('bus request timeout');
  }
}

test('a page call is given the proxy\u2019s budget, not a round trip\u2019s 30 seconds', async () => {
  const bus = new RecordingBus();
  const node = new WebuiNode(bus as never);
  const [fake, res] = response();

  const now = Date.now();
  await node.onCall(
    'tenant',
    callRequest('agent.status', await scope(node, 'tenant', 'agent')),
    res,
  );

  assert.equal(fake.status, 200);
  assert.deepEqual(JSON.parse(fake.body), { ok: true, value: 'answered' });
  const [sent] = bus.calls;
  assert.equal(sent?.to, 'agent');
  assert.equal(sent?.payload.cap, 'status');
  // What a page is waiting for is a control call, and the proxy in front of it already waits 15 minutes
  // for a POST; a page that gave up at a round trip's 30 seconds cut calls the proxy was still holding
  // (and the node was still running).
  assert.ok(
    sent !== undefined && sent.deadline - now >= 10 * 60_000,
    `a page call outlives a slow node, not ${((sent?.deadline ?? now) - now) / 1_000}s`,
  );
});

test('the allowance is the page call budget, and a short one cuts a slow answer', async () => {
  const bus = new DeadlineBus();
  const node = new WebuiNode(bus as never, { callTimeoutMs: 30 });
  const [fake, res] = response();

  const now = Date.now();
  await node.onCall('tenant', callRequest('agent.chat', await scope(node, 'tenant', 'agent')), res);

  // The page is told what the bus said, verbatim: nothing here rewrites an expired wait into a
  // different story (that is what made `something went wrong: bus request timeout` so hard to place).
  assert.deepEqual(JSON.parse(fake.body), { ok: false, error: 'bus request timeout' });
  const [sent] = bus.calls;
  assert.ok(
    sent !== undefined && sent.deadline - now <= 100,
    'the constructor option is what the envelope carries',
  );
});

test('one SSE connection carries multiple publishers with exact feed and tenant isolation', async () => {
  const webui = new WebuiNode({ async subscribe() {} } as never);
  const [fake, res] = response();
  await webui.onEvents('t', new URLSearchParams('feed=a:x&feed=b:y&feed=a:x'), res);
  try {
    webui.onEvent('t', 'a', 'x', 1, 'a');
    webui.onEvent('t', 'b', 'y', 2, 'b');
    webui.onEvent('t', 'a', 'y', 'wrong publisher', 'a');
    webui.onEvent('t', 'b', 'x', 'wrong topic', 'b');
    webui.onEvent('other', 'a', 'x', 'wrong tenant', 'a');
    const events = fake.body
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
    assert.deepEqual(events, [
      { node: 'a', topic: 'x', from: 'a', value: 1 },
      { node: 'b', topic: 'y', from: 'b', value: 2 },
    ]);
  } finally {
    fake.close?.();
  }
  assert.ok([...webui.feeds.values()].every((feed) => feed.size === 0));
});

test('feed URLs reject every invalid pair before subscribing, and can mix legacy topics', async () => {
  const webui = new TestWebuiNode();
  for (const query of [
    'feed=a:x&feed=b:../bad',
    'feed=a:x:y',
    'feed=:x',
    'feed=a:',
    'feed=../a:x',
  ]) {
    const [fake, res] = response();
    await webui.onEvents('t', new URLSearchParams(query), res);
    assert.equal(fake.status, 400);
  }
  assert.deepEqual(webui.topics, []);
  const [fake, res] = response();
  await webui.onEvents('t', new URLSearchParams('feed=a:x&node=b&topic=y'), res);
  fake.close?.();
  assert.deepEqual(webui.topics, ['a.x', 'b.y']);
});

test('live subscription updates keep existing feeds flowing without replacing SSE', async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const webui = new WebuiNode({
    async subscribe(topic: string) {
      if (topic === 'y') await wait;
    },
  } as never);
  const [fake, res] = response();
  const client = '12345678-1234-1234-1234-123456789012';
  await webui.onEvents('t', new URLSearchParams(`feed=a:x&client=${client}`), res);
  function request(feeds: string[]) {
    return {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ client, feeds }));
      },
    } as never;
  }
  try {
    const [reply, updateRes] = response();
    const update = webui.onSubscriptions('t', request(['a:x', 'b:y']), updateRes);
    await new Promise((resolve) => setImmediate(resolve));
    webui.onEvent('t', 'a', 'x', 'during subscribe', 'a');
    assert.match(fake.body, /during subscribe/);
    release();
    await update;
    assert.equal(reply.status, 200);
    webui.onEvent('t', 'b', 'y', 'new feed', 'b');
    assert.match(fake.body, /new feed/);
    assert.equal((fake.body.match(/: connected/g) ?? []).length, 1);
    const [wrongTenant, wrongRes] = response();
    await webui.onSubscriptions('other', request(['a:x']), wrongRes);
    assert.equal(wrongTenant.status, 404);
    const [, removeRes] = response();
    await webui.onSubscriptions('t', request(['b:y']), removeRes);
    webui.onEvent('t', 'a', 'x', 'removed feed', 'a');
    assert.doesNotMatch(fake.body, /removed feed/);
  } finally {
    release();
    fake.close?.();
  }
  assert.ok([...webui.feeds.values()].every((feed) => feed.size === 0));
  const [gone, goneRes] = response();
  await webui.onSubscriptions('t', request(['a:x']), goneRes);
  assert.equal(gone.status, 404);
});

test('HTTP /events?feed=a:x&feed=b:y sends both events in one response', async () => {
  const webui = new WebuiNode({ async subscribe() {} } as never);
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    void webui.onEvents('t', new URL(req.url!, 'http://localhost').searchParams, res).then(() => {
      webui.onEvent('t', 'a', 'x', 'first', 'a');
      webui.onEvent('t', 'b', 'y', 'second', 'b');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/events?feed=a:x&feed=b:y`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /text\/event-stream/);
    const reader = response.body!.getReader();
    let body = '';
    while (!body.includes('second')) {
      const { value, done } = await reader.read();
      if (done) break;
      body += new TextDecoder().decode(value);
    }
    await reader.cancel();
    const events = body
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)));
    assert.deepEqual(
      events.map(({ node, topic, value }) => [node, topic, value]),
      [
        ['a', 'x', 'first'],
        ['b', 'y', 'second'],
      ],
    );
    assert.equal(requests, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('the panel call can ask for the introduce onboarding page explicitly', async () => {
  const webui = new WebuiNode({} as never) as any;
  let seen: unknown[] = [];
  webui.call = async (...args: unknown[]) => {
    seen = args;
    return { ok: true, value: '<!doctype html>' };
  };
  assert.equal(await webui.panel('t', 'introduce', 'en', true), '<!doctype html>');
  assert.deepEqual(seen, ['t', 'introduce.ui', { language: 'en', onboarding: true }]);
  await webui.panel('t', 'introduce', 'en', false);
  assert.deepEqual(seen, ['t', 'introduce.ui', { language: 'en' }]);
});

test('a ui capability may return an explicit HTML envelope or a DivKit card', async () => {
  const webui = new WebuiNode({} as never) as any;
  webui.call = async () => ({ ok: true, value: { format: 'html', html: '<!doctype html>' } });
  assert.deepEqual(await webui.panel('t', 'x'), { format: 'html', html: '<!doctype html>' });

  webui.call = async () => ({ ok: true, value: { format: 'divkit', json: { card: {} } } });
  assert.deepEqual(await webui.panel('t', 'x'), { format: 'divkit', json: { card: {} } });

  webui.call = async () => ({ ok: true, value: { nope: true } });
  await assert.rejects(() => webui.panel('t', 'x'), /did not return HTML or a DivKit card/);
});

test('a DivKit panel is wrapped locally, with its card escaped into the boot payload', async () => {
  const webui = new WebuiNode({} as never);
  webui.panels = async () => [{ node: 'card', desc: '', icon: '' }];
  webui.panel = async () => ({
    format: 'divkit',
    theme: 'dark',
    json: { card: { text: '</script><script>alert(1)</script>' } },
  });
  const [fake, res] = response();
  await webui.onPanel('t', 'card', res, 'zh-CN');
  assert.equal(fake.status, 200);
  assert.match(fake.body, /\/webui\/divkit\/client\.js/);
  assert.match(fake.body, /\/webui\/divkit\/client\.css/);
  assert.ok(fake.body.includes('\\u003c/script\\u003e'));
  assert.ok(!fake.body.includes('</script><script>alert(1)</script>'));
  assert.ok(fake.body.includes('__NODE_AGENT_DIVKIT_BOOT__') === false);
  assert.ok(fake.body.includes('"theme":"dark"'));
  assert.ok(fake.body.includes('"uiArgs":{"language":"zh-CN"}'));
});

test('all served panels get the shared transport before SDK i18n, without double injection', async () => {
  const webui = new WebuiNode({} as never);
  webui.panels = async () => [{ node: 'provider', desc: '', icon: '' }];
  webui.panel = async () =>
    '<!doctype html><html><head><script src="/sdk/i18n-client.js"></script></head><body>page</body></html>';
  const [fake, res] = response();
  await webui.onPanel('t', 'provider', res);
  assert.equal(fake.status, 200);
  assert.ok(
    fake.body.indexOf('/webui/events-client.js') < fake.body.indexOf('/sdk/i18n-client.js'),
  );
  assert.match(fake.body, /\/webui\/events-broker\.js/);
  const injected = fake.body;
  webui.panel = async () => injected;
  const [again, againRes] = response();
  await webui.onPanel('t', 'provider', againRes);
  assert.equal(again.body, injected);
});

test('worker tenant pin is checked before subscribing or changing an authenticated stream', async () => {
  const webui = new TestWebuiNode();
  const [wrong, wrongRes] = response();
  await webui.onEvents('bob', new URLSearchParams('tenant=alice&feed=a:x'), wrongRes);
  assert.equal(wrong.status, 401);
  assert.deepEqual(webui.topics, []);
  const request = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ client: 'unused', tenant: 'alice', feeds: ['a:x'] }));
    },
  } as never;
  const [update, updateRes] = response();
  await webui.onSubscriptions('bob', request, updateRes);
  assert.equal(update.status, 401);
});

test('the shell offers Safari a real PNG favicon for its push banner', async () => {
  const webui = new WebuiNode({} as never) as any;
  webui.tenantOf = () => 'tenant';
  webui.languageOf = async () => 'en';
  const [fake, res] = response();
  await webui.onRequest({ method: 'GET', url: '/', headers: {} }, res);
  assert.equal(fake.status, 200);
  // Safari draws a web push banner with the site's own PNG: it ignores the `icon` option of
  // showNotification and cannot use a data: URL favicon, so the tile the manifest names is linked too.
  assert.match(
    fake.body,
    /<link rel="icon" type="image\/png" sizes="192x192" href="\/icon-192\.png" \/>/,
  );
  // And the path Safari asks for on its own reads the same tile (a 404 in a source tree: the PNG is
  // build output no rasterizer may have drawn).
  const [favicon, faviconRes] = response();
  await webui.onRequest({ method: 'GET', url: '/favicon.ico', headers: {} }, faviconRes);
  assert.ok([200, 404].includes(favicon.status), `unexpected ${favicon.status}`);
});

/** What a PNG tile paints, after undoing the per-scanline filters: how many of its pixels are
 *  opaque at all (a tile has a background of its own), how many are not the background's own
 *  colour (a tile a launcher shows carries a drawing on it), and how far that drawing reaches —
 *  its longest ray from the centre and its widest span, both in pixels. */
function tilePaint(png: Buffer): {
  size: number;
  total: number;
  opaque: number;
  inked: number;
  radius: number;
  span: number;
} {
  let width = 0;
  let height = 0;
  let channels = 4;
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      // 2 is RGB and 6 is RGBA: an opaque tile comes back as RGB, one with holes as RGBA.
      const colour = body[9]!;
      assert.ok(colour === 2 || colour === 6, `unexpected PNG colour type ${colour}`);
      channels = colour === 6 ? 4 : 3;
    } else if (type === 'IDAT') idat.push(body);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1);
    const filter = raw[start]!;
    const line = pixels.subarray(y * stride, (y + 1) * stride);
    raw.copy(line, 0, start + 1, start + 1 + stride);
    const prior = y === 0 ? undefined : pixels.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? line[x - channels]! : 0;
      const up = prior === undefined ? 0 : prior[x]!;
      const corner = prior === undefined || x < channels ? 0 : prior[x - channels]!;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - corner);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      line[x] = (line[x]! + add) & 0xff;
    }
  }
  const [red, green, blue] = pixels;
  let opaque = channels === 3 ? width * height : 0;
  let inked = 0;
  const mid = (width - 1) / 2;
  let radius = 0;
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * channels;
      if (channels === 4 && pixels[i + 3]! > 0) opaque += 1;
      if (pixels[i] === red && pixels[i + 1] === green && pixels[i + 2] === blue) continue;
      inked += 1;
      radius = Math.max(radius, Math.hypot(x - mid, y - mid));
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return {
    size: width,
    total: width * height,
    opaque,
    inked,
    radius,
    span: Math.max(right - left + 1, bottom - top + 1),
  };
}

test('the headless browser is handed a page that stretches the drawing to the window', (t) => {
  // A browser given the SVG document itself draws it at the 24px its root names, and the screenshot
  // is a speck in the corner of an empty tile: the drawing goes on a page of the window's size.
  const bin = mkdtempSync(join(tmpdir(), 'webui-chromium-'));
  const out = mkdtempSync(join(tmpdir(), 'webui-tile-'));
  t.after(() => {
    rmSync(bin, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });
  const calls = join(bin, 'calls');
  writeFileSync(
    join(bin, 'chromium'),
    [
      `#!${process.execPath}`,
      "const { appendFileSync, writeFileSync } = require('node:fs');",
      'const a = process.argv.slice(2);',
      'appendFileSync(' + JSON.stringify(calls) + ", a.join(' ') + '\\n');",
      "const shot = a.find((arg) => arg.startsWith('--screenshot='));",
      "writeFileSync(shot.slice('--screenshot='.length), Buffer.from(" +
        "'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64'));",
    ].join('\n') + '\n',
    { mode: 0o755 },
  );
  const made = rasterize(new URL('../src/icon.svg', import.meta.url).pathname, out, {
    env: { PATH: bin },
  });
  assert.ok(made);
  const args = readFileSync(calls, 'utf8');
  assert.match(args, /--window-size=192,192 --screenshot=\S+ data:text\/html/, 'a page is last');
  assert.doesNotMatch(args, /icon\.svg/, 'not the bare SVG document');
});

test('the drawn tile is a painted square with the mark on it, not an empty one', (t) => {
  const tile = new URL('../dist/icon-192.png', import.meta.url);
  if (!existsSync(tile)) {
    t.skip(
      'dist/ is only there after `npm run build`, and a build with no rasterizer draws no PNG',
    );
    return;
  }
  // A blank transparent 192 square is still a valid PNG of the right size, and so is a white one:
  // what tells a launcher's tile from an empty one is a background every pixel has and a mark
  // painted over it. A platform masks the square, so nothing may be transparent and the drawing
  // sits inside the middle 72% (the safe zone) with the padding around it.
  const paint = tilePaint(readFileSync(tile));
  assert.equal(paint.opaque, paint.total, 'every pixel is opaque: the tile is its own background');
  assert.ok(
    paint.inked > 2000 && paint.inked < paint.total * 0.4,
    `the 192 tile paints ${paint.inked} of ${paint.total} pixels over its background`,
  );
  // An app icon's artwork fills about 80% of its canvas (HIG: about a 10% margin), and a maskable
  // web icon is promised the middle 80% circle: the mark is big enough to read on a dock and its
  // longest ray stays inside that circle.
  assert.ok(
    paint.span >= paint.size * 0.65 && paint.span <= paint.size * 0.8,
    `the mark spans ${paint.span} of ${paint.size} px`,
  );
  assert.ok(
    paint.radius <= paint.size * 0.4,
    `its longest ray reaches ${((paint.radius / paint.size) * 100).toFixed(1)}% of the tile`,
  );
});

test('the shell hands Safari its own page colour to tint the web app title bar with', async () => {
  const webui = new WebuiNode({} as never) as any;
  webui.tenantOf = () => 'tenant';
  webui.languageOf = async () => 'en';
  const [fake, res] = response();
  await webui.onRequest({ method: 'GET', url: '/', headers: {} }, res);
  assert.equal(fake.status, 200);
  // Safari on a Mac does not read theme-color: a Dock app's title bar takes the page's own colour —
  // <body>'s background, or a sticky strip at the top edge (Safari 26) — so the body paints --bg and
  // the bars at the top are sticky with it. Light and dark follow the system.
  assert.match(fake.body, /--bg: #ffffff;/);
  assert.match(fake.body, /@media \(prefers-color-scheme: dark\) \{\s*:root \{\s*--bg: #1c1c1e;/);
  assert.match(fake.body, /body \{[^}]*background: var\(--bg\);/);
  assert.match(fake.body, /\.tabs \{[^}]*position: sticky;\s*top: 0;[^}]*background: var\(--bg\);/);
  // A phone and Chrome read the meta tag instead, one per appearance so the bar matches the page.
  assert.match(
    fake.body,
    /<meta name="theme-color" media="\(prefers-color-scheme: light\)" content="#ffffff" \/>/,
  );
  assert.match(
    fake.body,
    /<meta name="theme-color" media="\(prefers-color-scheme: dark\)" content="#1c1c1e" \/>/,
  );
});

test('node pages are sandboxed and delivered to the frame as data, never as shell markup', async () => {
  const webui = new WebuiNode({} as never) as any;
  const original = '<!doctype html><html><body><script>alert(1)</script></body></html>';
  webui.panels = async () => [{ node: 'provider', desc: '', icon: '' }];
  webui.panel = async () => original;
  const [fake, res] = response();
  await webui.onPanel('t', 'provider', res, 'en', false, true);
  assert.equal(fake.status, 200);
  assert.match(fake.headers['content-security-policy'], /^sandbox /);
  assert.doesNotMatch(fake.headers['content-security-policy'], /allow-same-origin/);
  assert.match(fake.headers['content-security-policy'], /form-action 'none'/);
  assert.equal(fake.headers['x-content-type-options'], 'nosniff');
  assert.doesNotMatch(fake.body, /<script>alert\(1\)<\/script>/);
  const encoded =
    /<script type="text\/plain" id="panel-data" data-ticket="[^"]+">([^<]+)<\/script>/.exec(
      fake.body,
    )?.[1];
  assert.ok(encoded);
  const decoded = Buffer.from(encoded, 'base64').toString();
  assert.match(decoded, /alert\(1\)/);
  assert.match(decoded, /\/webui\/events-client\.js/);
  assert.match(fake.body, /window\.NodeAgentPanel/);
});

test('the shell gets only status projections and cannot choose a destination', async () => {
  const calls: string[] = [];
  const node = new WebuiNode({
    async call({ to, payload }: any) {
      calls.push(`${to}.${payload.cap}`);
      return { payload: { ok: true, value: { initialized: true, online: true, extra: 'unused' } } };
    },
  } as never) as any;
  node.tenantOf = () => 'tenant';
  node.panels = async () => [{ node: 'notes', presence: 'state' }, { node: 'agent' }];
  for (const [path, expected] of [
    ['onboarding', { initialized: true }],
    ['presence', { notes: true }],
  ]) {
    const [fake, res] = response();
    await node.onRequest({ method: 'GET', url: `/webui/${path}?tool=other.run`, headers: {} }, res);
    assert.deepEqual(JSON.parse(fake.body), expected);
  }
  assert.deepEqual(calls, ['introduce.status', 'notes.state']);
});
