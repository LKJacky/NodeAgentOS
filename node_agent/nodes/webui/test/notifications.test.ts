// The webui's half of Web Push: the page's own routes, what they forward to system, and
// the service worker that turns a push into a notification.
//
// The destination list, the VAPID pair and the sending belong to the system node
// (../system/test covers them): what is pinned here is what the page and the worker can do, and
// that every answer about keys, destinations and sending is system's.
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { nodeManifestOfPackage, type BusSession } from '@node-agent/sdk';
import { WebuiNode } from '../src/index.ts';

/** A browser-side key pair, fixed: 0x11 * 32 is the private scalar, its public point is P256DH. */
const UA = createECDH('prime256v1');
UA.setPrivateKey(Buffer.from('11'.repeat(32), 'hex'));
const P256DH = UA.getPublicKey().toString('base64url');
const AUTH = 'MzMzMzMzMzMzMzMzMzMzMw';

const SUBSCRIPTION = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
  keys: { p256dh: P256DH, auth: AUTH },
};

const SECOND = {
  ...SUBSCRIPTION,
  endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/xyz',
};

interface StoredUnit {
  readonly meta: unknown;
  readonly revision: number;
}

/** One deployment in memory: the history node's units, and the two answers the system node gives
 *  this page's routes (its public key, and a send). */
class FakeDeployment {
  readonly units = new Map<string, StoredUnit>();
  /** The subscriptions the routes handed to system, in order. */
  readonly added: unknown[] = [];
  /** The endpoints the remove route handed to system. */
  readonly removed: string[] = [];
  readonly calls: string[] = [];
  key = 'BIhe9CuD6YsazqbtaAQ4_sbf0MS7sRg3xzahiR55RUdO1F4gBwYlZwGkU5cot4JlTqftSDlvpz6xJxw3lquYJzo';
  destinations = 1;
  down: string | undefined;

  history(tenant: string, cap: string, args: Record<string, unknown>): unknown {
    const id = `${tenant}\u0000${String(args.unitId)}`;
    if (cap === 'load') return { unit: this.units.get(id) ?? null };
    if (cap === 'save') {
      const row = this.units.get(id);
      const expected = Number(args.expectedRevision ?? 0);
      if ((row?.revision ?? 0) !== expected) throw new Error('revision conflict');
      const unit = { revision: expected + 1, meta: args.meta, createdAt: '', updatedAt: '' };
      this.units.set(id, unit);
      return { unit };
    }
    if (cap === 'delete') {
      this.units.delete(id);
      return undefined;
    }
    throw new Error(`history has no ${cap}`);
  }

  system(cap: string, args: Record<string, unknown>): unknown {
    this.calls.push(cap);
    if (this.down !== undefined) throw new Error(this.down);
    if (cap === 'notification_key') return { key: this.key, destinations: this.destinations };
    if (cap === 'add_notification_destination') {
      // The real system validates; the route only has to turn its refusal into a 400.
      const one = args.subscription as { endpoint?: unknown } | undefined;
      if (typeof one?.endpoint !== 'string' || !one.endpoint.startsWith('https://'))
        throw new Error('not a push subscription');
      this.added.push(args.subscription);
      return { destinations: [] };
    }
    if (cap === 'remove_notification_destination') {
      this.removed.push(String(args.endpoint ?? ''));
      return { destinations: [] };
    }
    throw new Error(`system has no ${cap}`);
  }

  /** The bus as WebuiNode sees it: its own name in the directory, history and the system node off it. */
  bus(): BusSession {
    return {
      call: async (envelope: {
        to: string;
        tenantId: string;
        payload: { cap: string; args: Record<string, unknown> };
      }) => {
        const answer = (payload: { ok: true; value: unknown } | { ok: false; error: string }) => ({
          id: 'result',
          type: 'result',
          from: envelope.to,
          to: 'webui',
          replyTo: 'call',
          tenantId: envelope.tenantId,
          payload,
        });
        try {
          const args = envelope.payload.args ?? {};
          const value =
            envelope.to === 'history'
              ? this.history(envelope.tenantId, envelope.payload.cap, args)
              : envelope.to === 'system'
                ? this.system(envelope.payload.cap, args)
                : (() => {
                    throw new Error(`unexpected call to ${envelope.to}`);
                  })();
          return answer({ ok: true, value });
        } catch (error) {
          return answer({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
      listNodes: async () => [{ name: 'webui', scope: 'shared' }],
    } as unknown as BusSession;
  }
}

/** Enough of a ServerResponse for the webui's own `send`. */
class Answer {
  status = 0;
  headers: Record<string, string> = {};
  body = '';
  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    this.headers = headers ?? {};
    return this;
  }
  end(body: unknown = ''): this {
    this.body = typeof body === 'string' ? body : Buffer.from(body as Uint8Array).toString();
    return this;
  }
}

async function visit(
  webui: WebuiNode,
  url: string,
  method = 'GET',
  body?: unknown,
): Promise<Answer> {
  const answer = new Answer();
  const text = body === undefined ? '' : JSON.stringify(body);
  const req = {
    method,
    url,
    headers:
      process.env.NODE_AGENT_USER_TENANT === undefined
        ? {}
        : { 'x-serve-user': process.env.NODE_AGENT_USER_TENANT },
    async *[Symbol.asyncIterator]() {
      if (text !== '') yield Buffer.from(text);
    },
  } as unknown as IncomingMessage;
  await webui.onRequest(req, answer as unknown as ServerResponse);
  return answer;
}

/** A node bound to one tenant, as a deployment's environment makes it. */
function asTenant<T>(tenant: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_AGENT_USER_TENANT;
  const previousSecret = process.env.NODE_AGENT_WEBUI_SECRET;
  const previousPlatform = process.env.SERVE_PLATFORM_SECRET;
  process.env.NODE_AGENT_USER_TENANT = tenant;
  delete process.env.NODE_AGENT_WEBUI_SECRET;
  delete process.env.SERVE_PLATFORM_SECRET;
  return run().finally(() => {
    if (previous === undefined) delete process.env.NODE_AGENT_USER_TENANT;
    else process.env.NODE_AGENT_USER_TENANT = previous;
    if (previousSecret !== undefined) process.env.NODE_AGENT_WEBUI_SECRET = previousSecret;
    if (previousPlatform !== undefined) process.env.SERVE_PLATFORM_SECRET = previousPlatform;
  });
}

test('the notification routes hand the page system’s key and its subscription', async () => {
  const deployment = new FakeDeployment();
  await asTenant('alice', async () => {
    const webui = new WebuiNode(deployment.bus());

    const key = await visit(webui, '/notifications/key');
    assert.equal(key.status, 200);
    assert.deepEqual(JSON.parse(key.body), { key: deployment.key, subscriptions: 1 });
    assert.ok(deployment.calls.includes('notification_key'), 'the key is system’s to give');

    const added = await visit(webui, '/notifications/subscriptions', 'POST', {
      subscription: SUBSCRIPTION,
    });
    assert.equal(added.status, 200);
    assert.deepEqual(JSON.parse(added.body), { ok: true });
    assert.deepEqual(
      deployment.added,
      [SUBSCRIPTION],
      'the subscription goes straight to system: webui keeps no copy',
    );

    const refused = await visit(webui, '/notifications/subscriptions', 'POST', {
      subscription: { endpoint: 'http://insecure', keys: SUBSCRIPTION.keys },
    });
    assert.equal(refused.status, 400, 'system’s refusal of a bad subscription is the page’s 400');

    const removed = await visit(webui, '/notifications/remove', 'POST', {
      endpoint: SUBSCRIPTION.endpoint,
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(JSON.parse(removed.body), { ok: true });
    assert.deepEqual(deployment.removed, [SUBSCRIPTION.endpoint]);

    // A system that cannot answer leaves the page without a key rather than with a made-up one.
    deployment.down = 'system is not on the bus';
    const dark = await visit(webui, '/notifications/key');
    assert.equal(dark.status, 502);
    assert.match(dark.body, /system is not on the bus/);

    const gone = await visit(webui, '/notifications/send', 'POST', { title: 'x' });
    assert.equal(gone.status, 404, 'sending is system.push_notification’s, not a shell route');
  });
});

test('nothing is parked here: the subscription is system’s and webui owns only the browser’s channel', async () => {
  const deployment = new FakeDeployment();
  await asTenant('alice', async () => {
    const webui = new WebuiNode(deployment.bus());
    await visit(webui, '/notifications/subscriptions', 'POST', { subscription: SUBSCRIPTION });
    await visit(webui, '/notifications/subscriptions', 'POST', { subscription: SECOND });
    assert.deepEqual(deployment.added, [SUBSCRIPTION, SECOND]);
    assert.deepEqual(deployment.calls, [
      'add_notification_destination',
      'add_notification_destination',
    ]);
  });
  assert.equal(
    deployment.units.size,
    0,
    'no unit is written: the destination list is the tenant’s system.notifications unit',
  );

  const manifest = nodeManifestOfPackage(fileURLToPath(new URL('..', import.meta.url)));
  assert.deepEqual(
    Object.keys(manifest.caps),
    ['browser_push'],
    'the webui puts one capability on the bus: asking its shell about the browser',
  );
  assert.deepEqual(manifest.caps['browser_push']?.callers, ['system'], 'and only system calls it');
});

/** A response that stays open, the way an event stream does. */
class Stream {
  status = 0;
  headers: Record<string, string> = {};
  body = '';
  destroyed = false;
  writableEnded = false;
  writableLength = 0;
  private readonly listeners = new Map<string, (() => void)[]>();
  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    this.headers = headers ?? {};
    return this;
  }
  write(chunk: string): boolean {
    this.body += chunk;
    return true;
  }
  end(body: unknown = ''): this {
    this.body += typeof body === 'string' ? body : '';
    this.writableEnded = true;
    return this;
  }
  on(event: string, listener: () => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  close(): void {
    this.destroyed = true;
    for (const listener of this.listeners.get('close') ?? []) listener();
  }
}

/** The shell's stream: a GET that never ends, as the shell document keeps it. */
async function openStream(webui: WebuiNode, url: string): Promise<Stream> {
  const stream = new Stream();
  const req = {
    method: 'GET',
    url,
    headers:
      process.env.NODE_AGENT_USER_TENANT === undefined
        ? {}
        : { 'x-serve-user': process.env.NODE_AGENT_USER_TENANT },
  } as unknown as IncomingMessage;
  await webui.onRequest(req, stream as unknown as ServerResponse);
  return stream;
}

test('browser_push goes out on the shell’s stream and comes back with the browser’s answer', async () => {
  await asTenant('alice', async () => {
    const webui = new WebuiNode(new FakeDeployment().bus());
    assert.deepEqual(
      await webui.browserPush('alice', 'status'),
      { supported: false },
      'no shell is open: there is nobody to ask',
    );

    const shell = await openStream(webui, '/notifications/browser');
    assert.match(
      shell.body,
      /^: open/,
      'the shell keeps a stream open for as long as its page lives',
    );

    const asked = webui.browserPush('alice', 'status');
    const line = shell.body.split('\n').find((row) => row.startsWith('data: '));
    assert.ok(line, 'the request lands on the stream');
    const request = JSON.parse(line.slice('data: '.length)) as { id: string; action: string };
    assert.equal(request.action, 'status');

    const answered = await visit(webui, '/notifications/browser', 'POST', {
      id: request.id,
      reply: { supported: true, permission: 'granted', subscribed: true },
    });
    assert.equal(answered.status, 204);
    assert.deepEqual(await asked, { supported: true, permission: 'granted', subscribed: true });

    const stale = await visit(webui, '/notifications/browser', 'POST', {
      id: request.id,
      reply: {},
    });
    assert.equal(stale.status, 404, 'an id nobody waits for is dropped');
    await assert.rejects(
      async () => await webui.browserPush('alice', 'nope'),
      /browser_push wants action/,
    );
    shell.close();
    webui.close();
  });
});

/** The service worker, loaded the way a browser loads it: a script whose only world is `self`. */
function loadWorker(
  windows: { url: string; focus: () => Promise<void> }[] = [],
  options: {
    tileMissing?: boolean;
    openRefused?: boolean;
    lateWindow?: { url: string };
  } = {},
) {
  let looked = 0;
  const handlers: Record<string, (event: any) => void> = {};
  const shown: { title: string; options: any }[] = [];
  const opened: string[] = [];
  const focused: string[] = [];
  const fetched: string[] = [];
  let subscribed: any;

  const scope: any = {
    addEventListener: (type: string, handler: (event: any) => void) => {
      handlers[type] = handler;
    },
    location: { origin: 'http://127.0.0.1:8790' },
    skipWaiting: async () => {},
    registration: {
      showNotification: async (title: string, options: any) => {
        shown.push({ title, options });
      },
      pushManager: {
        subscribe: async (options: any) => {
          subscribed = options;
          return { toJSON: () => SUBSCRIPTION };
        },
      },
    },
    clients: {
      claim: async () => {},
      matchAll: async () => {
        looked += 1;
        const late = options.lateWindow;
        return late !== undefined && looked > 1
          ? [...windows, { url: late.url, focus: async () => void focused.push(late.url) }]
          : windows;
      },
      openWindow: async (url: string) => {
        opened.push(url);
        return options.openRefused ? null : { url, focus: async () => {} };
      },
    },
  };
  // A build without a rasterizer serves no PNG tiles: `/notifications/key` still answers and the
  // worker still has to install, with the core shell only.
  const cache = {
    addAll: async (paths: string[] = []) => {
      if (options.tileMissing && paths.some((path) => path.endsWith('.png')))
        throw new Error('404 tile');
    },
    add: async (path: string) => {
      if (options.tileMissing) throw new Error(`404 ${path}`);
    },
    match: async () => undefined,
    put: async () => {},
  };
  const store = { open: async () => cache, keys: async () => [], delete: async () => true };
  const fetchFake = async (url: string, init?: any) => {
    fetched.push(init === undefined ? url : `${url} ${init.method}`);
    if (url === '/notifications/key')
      return { ok: true, json: async () => ({ key: P256DH }), text: async () => '' };
    return { ok: true, json: async () => ({}), text: async () => '' };
  };
  const script = readFileSync(new URL('../src/sw.js', import.meta.url), 'utf8');
  new Function('self', 'caches', 'fetch', 'Response', script)(scope, store, fetchFake, Response);
  return {
    handlers,
    shown,
    opened,
    focused,
    fetched,
    subscribed: () => subscribed,
    /** Run one event and wait for what its handler asked to be kept alive. */
    async fire(type: string, event: any): Promise<void> {
      const waiting: Promise<unknown>[] = [];
      handlers[type]!({
        ...event,
        waitUntil: (promise: Promise<unknown>) => waiting.push(promise),
      });
      await Promise.all(waiting);
    },
  };
}

test('install caches the core shell and shrugs off the tiles the build never drew', async () => {
  const worker = loadWorker([], { tileMissing: true });
  await worker.fire('install', {});
});

test('a push wakes the worker into one system notification, in the positive case and in the worst', async () => {
  const worker = loadWorker();
  await worker.fire('push', {
    data: {
      json: () => ({
        title: 'done',
        body: 'the turn is over',
        tag: 'agent.turn',
        url: '/panel/agent',
      }),
    },
  });
  assert.deepEqual(worker.shown[0], {
    title: 'done',
    options: {
      body: 'the turn is over',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: '/panel/agent' },
      tag: 'agent.turn',
    },
  });

  // Not JSON: still something on screen, because userVisibleOnly is a promise to the browser.
  await worker.fire('push', {
    data: {
      json: () => {
        throw new Error('not json');
      },
      text: () => 'raw text',
    },
  });
  assert.equal(worker.shown[1]!.title, 'node_agent');
  assert.equal(worker.shown[1]!.options.body, 'raw text');

  // A url the payload chose cannot leave this origin; an empty push still shows the default title.
  await worker.fire('push', { data: { json: () => ({ url: 'https://evil.example/x' }) } });
  assert.equal(worker.shown[2]!.options.data.url, '/');
  await worker.fire('push', { data: null });
  assert.equal(worker.shown[3]!.title, 'node_agent');
});

test('a click focuses the shell already open, or opens the page the notification named', async () => {
  const open = loadWorker([
    {
      url: 'http://127.0.0.1:8790/panel/agent',
      focus: async () => {
        open.focused.push('/panel/agent');
      },
    },
  ]);
  let closed = false;
  await open.fire('notificationclick', {
    notification: { close: () => (closed = true), data: { url: '/panel/agent' } },
  });
  assert.ok(closed, 'the notification is dismissed before anything else');
  assert.deepEqual(open.focused, ['/panel/agent']);
  assert.deepEqual(open.opened, [], 'a window was already there: no second one');

  const closed2 = loadWorker([]);
  await closed2.fire('notificationclick', {
    notification: { close: () => {}, data: { url: '/panel/agent' } },
  });
  assert.deepEqual(closed2.opened, ['/panel/agent']);
});

test('a click Safari opens nothing for still takes a window that appears a moment later', async () => {
  // Safari answers `openWindow` at once and opens no window at all; on iOS it can answer before the
  // window it did open exists. A click must not give up while that window is on its way.
  const worker = loadWorker([], {
    openRefused: true,
    lateWindow: { url: 'http://127.0.0.1:8790/' },
  });
  await worker.fire('notificationclick', {
    notification: { close: () => {}, data: { url: '/' } },
  });
  assert.deepEqual(worker.opened, ['/']);
  assert.deepEqual(worker.focused, ['http://127.0.0.1:8790/']);
});

test('a rotated subscription is minted again for the same key and registered with the node', async () => {
  const worker = loadWorker();
  await worker.fire('pushsubscriptionchange', {});
  assert.deepEqual(worker.fetched, ['/notifications/key', '/notifications/subscriptions POST']);
  assert.equal(worker.subscribed().userVisibleOnly, true);
  assert.equal(worker.subscribed().applicationServerKey.length, 65);
  assert.deepEqual(worker.subscribed().applicationServerKey[0], 4);
});
