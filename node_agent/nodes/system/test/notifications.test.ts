// The system node's half of Web Push: the VAPID pair, the destination list, and the sending itself.
//
// These tests talk to the node's handlers directly over a history double, because
// what is being pinned is the stored shape and the decisions — not the bus (system.test.ts covers
// the capabilities end to end, and webui/test covers the page's side).
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, createVerify, hkdfSync } from 'node:crypto';
import test from 'node:test';
import type { NodeContext, ToolArgs } from '@node-agent/sdk';
import { SystemNode, pushMessageOf, setSystemScheduler } from '../src/index.ts';
import { NOTIFICATIONS_UNIT, type NotificationsView } from '../src/notifications.ts';
import {
  newVapid,
  readSubscription,
  seal,
  sendPush,
  vapidToken,
  type PushSubscription,
} from '../src/push.ts';

// A browser-side key pair, fixed: 0x11 * 32 is the private scalar, its public point is P256DH.
const UA_PRIVATE = '11'.repeat(32);
const UA = createECDH('prime256v1');
UA.setPrivateKey(Buffer.from(UA_PRIVATE, 'hex'));
const P256DH = UA.getPublicKey().toString('base64url');
const AUTH = 'MzMzMzMzMzMzMzMzMzMzMw';
const NUL = String.fromCharCode(0);

/** The receiving half of RFC 8291, written here so the test proves the round trip and not itself. */
function open(body: Buffer, d: string, auth: string): Buffer {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const ua = createECDH('prime256v1');
  ua.setPrivateKey(Buffer.from(d, 'hex'));
  const shared = ua.computeSecret(asPublic);
  const ikm = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.from(auth, 'base64url'),
      Buffer.concat([Buffer.from('WebPush: info' + NUL), ua.getPublicKey(), asPublic]),
      32,
    ),
  );
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm' + NUL), 16),
  );
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce' + NUL), 12),
  );
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  assert.equal(plain[plain.length - 1], 2, 'the last record ends with the 0x02 delimiter');
  return plain.subarray(0, plain.length - 1);
}

/** The public half of a VAPID pair as a key node:crypto can verify with. */
function publicKeyOf(raw: string) {
  const point = Buffer.from(raw, 'base64url');
  return createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
}

const SUBSCRIPTION: PushSubscription = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
  keys: { p256dh: P256DH, auth: AUTH },
};

const SECOND: PushSubscription = {
  ...SUBSCRIPTION,
  endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/xyz',
};

test('seal matches the record another implementation produced for the same inputs', () => {
  // Fixed keys, salt, payload: the record on the right was produced by web-push's http_ece with the
  // same inputs, so matching it byte for byte is interop, not a round trip with ourselves.
  const body = seal(P256DH, AUTH, Buffer.from('When I grow up, I want to be a watermelon'), {
    salt: Buffer.from('44'.repeat(16), 'hex'),
    privateKey: Buffer.from('22'.repeat(32), 'hex'),
  });
  assert.equal(
    body.toString('base64url'),
    'RERERERERERERERERERERAAAEABBBNZak5d8qj0bCBhS_1ennkZfFmBXcwS66tUF3TpIWJzzUBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoUWgxUZ5YQOQWrHHjP-VdqXBamqAokoq2sv-4_xN97QmwUCCpsYEMNhQFQxDFuA1I_zWvLLPVTIpEbC',
  );
});

test('seal opens back to the payload, and its header says aes128gcm with the sender key inline', () => {
  const payload = Buffer.from(JSON.stringify({ title: 'done', body: 'the turn is over' }));
  const body = seal(P256DH, AUTH, payload);
  const idlen = body[20]!;
  assert.equal(idlen, 65, 'the key id in the header is a whole P-256 point');
  assert.equal(body.readUInt32BE(16), 4096);
  assert.deepEqual(open(body, UA_PRIVATE, AUTH), payload);
});

test('a VAPID token is an ES256 JWT for the endpoint origin, and it verifies with the public key', () => {
  const vapid = newVapid();
  const now = 1_700_000_000_000;
  const token = vapidToken(
    'https://fcm.googleapis.com/fcm/send/abc123',
    vapid,
    'mailto:a@b.c',
    now,
  );
  const [header, claims, signature] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header!, 'base64url').toString()), {
    typ: 'JWT',
    alg: 'ES256',
  });
  const said = JSON.parse(Buffer.from(claims!, 'base64url').toString());
  assert.equal(
    said.aud,
    'https://fcm.googleapis.com',
    'the audience is the push service, never the path',
  );
  assert.equal(said.sub, 'mailto:a@b.c');
  assert.ok(said.exp > now / 1000, 'the token has not expired yet');
  assert.ok(said.exp - now / 1000 <= 24 * 60 * 60, 'and never lives longer than the spec allows');
  const verifier = createVerify('sha256');
  verifier.update(`${header}.${claims}`);
  verifier.end();
  assert.ok(
    verifier.verify(
      { key: publicKeyOf(vapid.publicKey), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature!, 'base64url'),
    ),
    'the signature is the deployment private key over header.claims, R||S',
  );
});

test('sendPush posts an aes128gcm body with a VAPID authorization and reads 404/410 as gone', async () => {
  const vapid = newVapid();
  const sent: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: Uint8Array;
  }[] = [];
  const answer = (status: number) => async (url: string, init: (typeof sent)[number]) => {
    sent.push({ url, method: init.method, headers: init.headers, body: init.body });
    return { status };
  };

  const outcome = await sendPush(
    answer(201),
    SUBSCRIPTION,
    { title: 'hi', body: 'there' },
    vapid,
    'mailto:a@b.c',
    { ttl: 60 },
  );
  assert.deepEqual(outcome, { status: 201, gone: false });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.url, SUBSCRIPTION.endpoint);
  assert.equal(sent[0]!.method, 'POST');
  assert.equal(sent[0]!.headers.TTL, '60');
  assert.equal(sent[0]!.headers['Content-Encoding'], 'aes128gcm');
  assert.match(
    sent[0]!.headers.Authorization ?? '',
    new RegExp(`^vapid t=[^,]+, k=${vapid.publicKey}$`),
  );
  assert.deepEqual(
    JSON.parse(open(Buffer.from(sent[0]!.body!), UA_PRIVATE, AUTH).toString()),
    { title: 'hi', body: 'there' },
    'the push service cannot read this: only the browser key can',
  );
  assert.deepEqual(
    await sendPush(answer(410), SUBSCRIPTION, { title: 'x' }, vapid, 'mailto:a@b.c'),
    { status: 410, gone: true },
  );
  assert.deepEqual(
    await sendPush(answer(404), SUBSCRIPTION, { title: 'x' }, vapid, 'mailto:a@b.c'),
    { status: 404, gone: true },
  );
  assert.deepEqual(
    await sendPush(answer(500), SUBSCRIPTION, { title: 'x' }, vapid, 'mailto:a@b.c'),
    { status: 500, gone: false },
  );
});

test('a subscription is a https endpoint with a P-256 point and an auth secret, or nothing', () => {
  assert.ok(readSubscription(SUBSCRIPTION));
  const bad: unknown[] = [
    null,
    'https://example.com',
    { endpoint: 'http://fcm.googleapis.com/x', keys: SUBSCRIPTION.keys },
    { endpoint: 'not a url', keys: SUBSCRIPTION.keys },
    { endpoint: SUBSCRIPTION.endpoint, keys: { p256dh: 'AAAA', auth: AUTH } },
    { endpoint: SUBSCRIPTION.endpoint, keys: { p256dh: P256DH, auth: 'AAAA' } },
    { endpoint: SUBSCRIPTION.endpoint },
  ];
  for (const value of bad) assert.equal(readSubscription(value), null, JSON.stringify(value));
});

interface StoredUnit {
  readonly meta: unknown;
  readonly revision: number;
}

interface Fixture {
  /** Every request that reached the push service. */
  readonly sent: { url: string; headers: Record<string, string>; body?: Uint8Array }[];
  /** What the push service answers for one endpoint (default 201). */
  readonly statuses: Map<string, number>;
  /** The units in the history double, by unit id. */
  readonly units: Map<string, StoredUnit>;
  /** Every call this node made to another node, in order (webui, so far). */
  readonly outbound: { node: string; cap: string; args: ToolArgs }[];
  /** Arms the next history save: runs first, as the other writer landing between this call's read
   *  and its write. One shot — the nested call's own save is not armed. */
  beforeSave?: () => Promise<void> | void;
  /** When set, history refuses every save with this sentence instead of saving. */
  saveError?: string;
  /** How many history saves were attempted. */
  readonly saveAttempts: number;
  call(cap: string, args?: ToolArgs, from?: string): Promise<unknown>;
  /** A new process: whatever the node bound is gone, and the unit is all that is left. */
  restart(): void;
}

/** One system node over a history double, the way serve.ts binds it. */
async function withSystem(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const units = new Map<string, StoredUnit>();
  const sent: Fixture['sent'] = [];
  const statuses = new Map<string, number>();
  const kept = new Map<string, unknown>();

  const outbound: Fixture['outbound'] = [];
  const call = async (node: string, cap: string, args: ToolArgs): Promise<unknown> => {
    if (node === 'webui') {
      // The shell in the browser answers what its browser said; the page asks this node.
      outbound.push({ node, cap, args });
      if (cap !== 'browser_push') throw new Error(`unexpected call ${node}.${cap}`);
      if (args.action === 'status')
        return { supported: true, permission: 'granted', subscribed: false };
      return { ok: true };
    }
    if (node === 'history') {
      const id = String(args.unitId ?? '');
      if (cap === 'load') return { unit: units.get(id) ?? null };
      if (cap === 'save') {
        fixture.saveAttempts += 1;
        const other = fixture.beforeSave;
        fixture.beforeSave = undefined;
        if (other !== undefined) await other();
        if (fixture.saveError !== undefined) throw new Error(fixture.saveError);
        const row = units.get(id);
        const expected = Number(args.expectedRevision ?? 0);
        if ((row?.revision ?? 0) !== expected) throw new Error('revision conflict');
        // A copy, so a later mutation cannot change what history kept.
        const unit: StoredUnit = {
          meta: JSON.parse(JSON.stringify(args.meta ?? null)),
          revision: expected + 1,
        };
        units.set(id, unit);
        return { unit };
      }
      throw new Error(`unexpected history cap ${cap}`);
    }
    throw new Error(`unexpected call ${node}.${cap}`);
  };

  const fetch = async (
    url: string,
    init: { headers: Record<string, string>; body?: Uint8Array },
  ) => {
    sent.push({ url, headers: init.headers, body: init.body });
    return { status: statuses.get(url) ?? 201 };
  };

  const scope = {
    tenantId: 'notifications-test',
    nodeId: 'system',
    nodeAgentHome: '',
    home: '',
    call,
    fetch,
    publish: () => {},
    subscribe: async () => {},
    listNodes: async () => [],
    listCapabilities: async () => [],
  };

  const nodeFor = (from: string): SystemNode =>
    new SystemNode({
      tenantId: 'notifications-test',
      from,
      nodeId: 'system',
      deadline: Date.now() + 10_000,
      signal: new AbortController().signal,
      call: async (node: string, cap: string, args: ToolArgs) => await call(node, cap, args),
      publish: () => {},
      fetch: fetch as unknown as typeof fetch,
      bind: (key: string, create: (scope: unknown) => unknown) => {
        const found = kept.get(key);
        if (found !== undefined) return found;
        const created = create(scope);
        kept.set(key, created);
        return created;
      },
      unbind: (key: string) => kept.delete(key),
    } as unknown as NodeContext);

  setSystemScheduler(null);
  const fixture: Fixture = {
    sent,
    statuses,
    units,
    outbound,
    saveAttempts: 0,
    call: async (cap: string, args: ToolArgs = {}, from = 'webui') => {
      const handler = nodeFor(from).handlers[cap];
      assert.ok(handler !== undefined, `system has no ${cap}`);
      return await handler(args);
    },
    restart: () => kept.clear(),
  };
  await run(fixture);
}

test('destinations arrive as the page registered them, and an empty list sends nothing', async () => {
  await withSystem(async (fixture) => {
    assert.deepEqual(await fixture.call('notifications'), { destinations: [] });
    assert.deepEqual(
      await fixture.call('push_notification', { title: 'x' }),
      { sent: 0, failed: 0, removed: 0 },
      'nobody subscribed: there is nothing to send to',
    );
    assert.equal(fixture.sent.length, 0);

    await fixture.call('add_notification_destination', { subscription: SUBSCRIPTION });
    const view = (await fixture.call('add_notification_destination', {
      subscription: SECOND,
    })) as NotificationsView;
    assert.deepEqual(
      view.destinations.map((d) => d.host),
      ['fcm.googleapis.com', 'updates.push.services.mozilla.com'],
    );
    assert.equal(
      new Set(view.destinations.map((d) => d.id)).size,
      2,
      'each destination its own id',
    );
    assert.equal(
      JSON.stringify(view).includes('abc123'),
      false,
      'the endpoint never leaves the node: a page gets an id and a host',
    );

    // The same browser subscribing again is still one row: an endpoint is a destination, not a visit.
    const again = (await fixture.call('add_notification_destination', {
      subscription: { ...SECOND, keys: { ...SECOND.keys, auth: AUTH } },
    })) as NotificationsView;
    assert.equal(again.destinations.length, 2);
    assert.deepEqual(again.destinations, view.destinations, 'ids do not move');

    // Every destination on the list gets the push; there is no switch to leave one out.
    assert.deepEqual(
      await fixture.call('push_notification', { title: 'done', body: 'the turn is over' }),
      { sent: 2, failed: 0, removed: 0 },
    );
    assert.deepEqual(
      fixture.sent.map((one) => one.url),
      [SUBSCRIPTION.endpoint, SECOND.endpoint],
    );

    // The list is the tenant’s unit in history: a new process reads it back.
    assert.ok(fixture.units.has(NOTIFICATIONS_UNIT));
    fixture.restart();
    assert.deepEqual(await fixture.call('notifications'), view);
  });
});

test('a send reaches every destination on the list, and forgets the one the push service dropped', async () => {
  await withSystem(async (fixture) => {
    await fixture.call('add_notification_destination', { subscription: SUBSCRIPTION });
    await fixture.call('add_notification_destination', { subscription: SECOND });

    fixture.statuses.set(SECOND.endpoint, 410);
    assert.deepEqual(await fixture.call('push_notification', { title: 'done' }), {
      sent: 1,
      failed: 0,
      removed: 1,
    });
    const left = (await fixture.call('notifications')) as NotificationsView;
    assert.deepEqual(
      left.destinations.map((d) => d.host),
      ['fcm.googleapis.com'],
      'a gone subscription is not tried again',
    );

    // A refusal is one line in the count: the row stays, the next push tries it again.
    fixture.statuses.set(SUBSCRIPTION.endpoint, 500);
    assert.deepEqual(await fixture.call('push_notification', { title: 'done' }), {
      sent: 0,
      failed: 1,
      removed: 0,
    });
    assert.equal(
      ((await fixture.call('notifications')) as NotificationsView).destinations.length,
      1,
    );

    // A browser that subscribes later is added to the list.
    const grown = (await fixture.call('add_notification_destination', {
      subscription: SECOND,
    })) as NotificationsView;
    assert.equal(grown.destinations.length, 2);
    assert.deepEqual(
      grown.destinations.map((d) => d.host),
      ['fcm.googleapis.com', 'updates.push.services.mozilla.com'],
    );

    await assert.rejects(
      async () => await fixture.call('push_notification', {}),
      /a notification needs a title or a body/,
    );
  });
});

test('a notification always says where a click goes, the shell by default', () => {
  assert.deepEqual(pushMessageOf({ title: 'done' }), { title: 'done', url: '/' });
  assert.deepEqual(pushMessageOf({ body: 'x', url: '/panel/system' }), {
    body: 'x',
    url: '/panel/system',
  });
  // A url that is not a path on this site is not somewhere to send a click: the shell it is.
  assert.deepEqual(pushMessageOf({ body: 'x', url: 'https://example.com/' }), {
    body: 'x',
    url: '/',
  });
  assert.deepEqual(pushMessageOf({ body: 'x', url: '//evil.example/' }), { body: 'x', url: '/' });
  assert.throws(() => pushMessageOf({}), /a notification needs a title or a body/);
});

test('notification_key answers webui only, and the pair it hands out is made once and kept', async () => {
  await withSystem(async (fixture) => {
    await assert.rejects(
      async () => await fixture.call('notification_key', {}, 'agent'),
      /webui only/,
      'no other node reads the tenant\u2019s key pair out of the node',
    );
    const first = (await fixture.call('notification_key', {}, 'webui')) as {
      key: string;
      destinations: number;
    };
    assert.equal(first.key.length, 87, 'the public half is a 65-byte P-256 point, base64url');
    assert.equal(first.destinations, 0);

    await fixture.call('add_notification_destination', { subscription: SUBSCRIPTION });
    const second = (await fixture.call('notification_key', {}, 'webui')) as {
      key: string;
      destinations: number;
    };
    assert.equal(second.key, first.key, 'the browser pins the same key every time');
    assert.equal(second.destinations, 1, 'and the count is the destinations it holds');

    fixture.restart();
    const after = (await fixture.call('notification_key', {}, 'webui')) as { key: string };
    assert.equal(after.key, first.key, 'the pair lives in the unit, not in this process');

    await fixture.call('push_notification', { title: 'hi' });
    assert.match(
      fixture.sent[0]!.headers.Authorization ?? '',
      new RegExp(`k=${first.key}$`),
      'and it is the pair the push is signed with',
    );
  });
});

test('a write that lost a race reads the unit again, and both changes stay', async () => {
  await withSystem(async (fixture) => {
    await fixture.call('add_notification_destination', { subscription: SUBSCRIPTION });
    const saves = fixture.saveAttempts;
    // The other browser subscribes between this call's read and its write.
    fixture.beforeSave = async () => {
      await fixture.call('add_notification_destination', { subscription: SECOND });
    };
    const third = { ...SUBSCRIPTION, endpoint: 'https://fcm.googleapis.com/fcm/send/third' };
    const view = (await fixture.call('add_notification_destination', {
      subscription: third,
    })) as NotificationsView;
    assert.deepEqual(
      view.destinations.map((d) => d.host),
      ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'fcm.googleapis.com'],
      'the retried write read the other row and kept both',
    );
    assert.equal(
      fixture.saveAttempts - saves,
      3,
      'one refused write, the row the other writer saved, and the retry',
    );
    const stored = fixture.units.get(NOTIFICATIONS_UNIT)?.meta as { destinations: unknown[] };
    assert.equal(stored.destinations.length, 3, 'and the unit holds all three');
  });
});

test('a refusal that is not a lost race is the answer, not a retry', async () => {
  await withSystem(async (fixture) => {
    fixture.saveError = 'disk is full';
    await assert.rejects(
      async () =>
        await fixture.call('add_notification_destination', { subscription: SUBSCRIPTION }),
      /disk is full/,
    );
    assert.equal(fixture.saveAttempts, 1, 'one try: nothing about the unit moved');
    assert.equal(fixture.units.size, 0, 'and nothing was written');
  });
});

test('a destination is deleted by its id or by the browser’s endpoint', async () => {
  await withSystem(async (fixture) => {
    await fixture.call('add_notification_destination', { subscription: SUBSCRIPTION });
    const two = (await fixture.call('add_notification_destination', {
      subscription: SECOND,
    })) as NotificationsView;

    // A browser turning itself off knows its endpoint, not the page’s id.
    const one = (await fixture.call('remove_notification_destination', {
      endpoint: SECOND.endpoint,
    })) as NotificationsView;
    assert.deepEqual(
      one.destinations.map((d) => d.id),
      [two.destinations[0]!.id],
    );
    // A browser that is not on the list: nothing changes.
    const same = (await fixture.call('remove_notification_destination', {
      endpoint: 'https://fcm.googleapis.com/fcm/send/never-seen',
    })) as NotificationsView;
    assert.deepEqual(same, one);

    // A row the page deletes is named by the id the page was given.
    const none = (await fixture.call('remove_notification_destination', {
      id: one.destinations[0]!.id,
    })) as NotificationsView;
    assert.deepEqual(none, { destinations: [] });
    assert.deepEqual(
      await fixture.call('push_notification', { title: 'x' }),
      { sent: 0, failed: 0, removed: 0 },
      'after the last delete there is nothing to send to',
    );
    assert.equal(fixture.sent.length, 0);

    // What is not a push subscription never reaches the list.
    await assert.rejects(
      async () =>
        await fixture.call('add_notification_destination', {
          subscription: { endpoint: 'http://fcm.googleapis.com/x' },
        }),
      /not a push subscription/,
    );
    await assert.rejects(
      async () => await fixture.call('remove_notification_destination', {}),
      /wants an id or an endpoint/,
    );
  });
});

test('browser_push is the browser’s own answer, asked through webui', async () => {
  await withSystem(async (fixture) => {
    assert.deepEqual(await fixture.call('browser_push', { action: 'status' }, 'webui'), {
      supported: true,
      permission: 'granted',
      subscribed: false,
    });
    assert.deepEqual(fixture.outbound, [
      { node: 'webui', cap: 'browser_push', args: { action: 'status' } },
    ]);

    await fixture.call('browser_push', { action: 'enable' }, 'webui');
    assert.equal(fixture.outbound[1]?.args.action, 'enable');

    await assert.rejects(
      async () => await fixture.call('browser_push', { action: 'nope' }, 'webui'),
      /browser_push wants action/,
    );
    assert.equal(fixture.outbound.length, 2, 'a bad action never leaves this node');
  });
});
