// One tenant's push destinations, the VAPID pair that signs for them, and the sending itself.
//
// The browsers belong to the webui node — it is the page they registered with and the only node
// that speaks HTTP to them. Each subscription arrives here as it is minted: the page's route hands
// it over through `add_notification_destination`, and it becomes one row of the tenant's list;
// `remove_notification_destination` deletes one. A tenant keeps its state in one SDK unit:
//
//   unit `system.notifications`   { version: 1, vapid?, destinations: [{ id, endpoint, keys }] }
//
// There is no switch: every destination on the list is pushed to, and a browser is off once its row
// is deleted (or once the push service says it is gone — 404 / 410 — which drops it by itself).
//
// Nothing is kept in the process between calls: the unit is the state. A write carries the revision
// its read saw, so two writers at the same moment cannot lose each other's change — the store
// refuses the second and the loser reads again.
import { createHash } from 'node:crypto';
import type { ToolArgs } from '@node-agent/sdk';
import {
  newVapid,
  readSubscription,
  sendPush,
  type PushFetch,
  type PushMessage,
  type VapidKeys,
} from './push.ts';

/** The `sub` claim of every VAPID token: RFC 8292 asks for a way to reach the sender. */
const SUBJECT = 'https://github.com/LKJacky/NodeAgentOS';

/** The SDK unit a tenant's destination list is filed in. */
export const NOTIFICATIONS_UNIT = 'system.notifications';

/** What one `send` did: delivered, refused, and forgotten. */
export type SendResult = { sent: number; failed: number; removed: number };

/** One browser that will be pushed to. There is no per-browser switch: a destination is on until
 *  the reader deletes it, and an empty list sends nothing at all. */
export interface PushDestination {
  id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** What the unit holds: the VAPID pair and every destination. */
export interface StoredNotifications {
  version: 1;
  vapid?: VapidKeys;
  destinations: PushDestination[];
}

/** One destination as the pages see it: an id to delete it by, and where it goes — never its keys. */
export type DestinationView = { id: string; host: string };

export type NotificationsView = { destinations: DestinationView[] };

/** The one thing this service asks of the bus: call a capability and be handed its value. */
export type Call = <T>(node: string, cap: string, args: ToolArgs) => Promise<T>;

/** What the reader's browser can be asked: report its push state, or turn its subscription on or
 *  off. The browser is the shell's to reach, not a node's (see `browser`). */
export type BrowserAction = 'status' | 'enable' | 'disable';

export interface NotificationsOptions {
  readonly call: Call;
  /** A stand-in for `fetch` in tests. */
  readonly fetch?: PushFetch;
}

/** A destination's id: the endpoint's digest, so the same browser is the same row every time and the
 *  endpoint itself never has to be shown to anyone but the push service. */
function destinationId(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex').slice(0, 12);
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return '';
  }
}

/** The rows a unit holds, kept only when they are whole: a row without an endpoint is not a browser. */
function destinationsFrom(value: unknown): PushDestination[] {
  if (!Array.isArray(value)) return [];
  const rows: PushDestination[] = [];
  for (const row of value) {
    if (row === null || typeof row !== 'object') continue;
    const one = row as Partial<PushDestination>;
    const subscription = readSubscription({ endpoint: one.endpoint, keys: one.keys });
    if (subscription === null) continue;
    rows.push({
      id:
        typeof one.id === 'string' && one.id !== '' ? one.id : destinationId(subscription.endpoint),
      endpoint: subscription.endpoint,
      keys: subscription.keys,
    });
  }
  return rows;
}

/** How many times one edit is tried when the unit moves under it: two writers at the same moment
 *  (a page subscribing while a send cleans up its list) collide on the revision, and the loser
 *  simply reads again. */
const WRITE_ATTEMPTS = 3;

/** Whether a refused write was the comparison failing — the one refusal a re-read fixes. The store
 *  answers with a sentence (`RevisionConflictError` in the history node). */
function isConflict(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /revision conflict|changed concurrently|expected revision/i.test(text);
}

/** One tenant's notifications: the unit's destination list and the sending. An instance keeps
 *  nothing — every call reads the tenant's unit, and writes back against the revision it read. */
export class Notifications {
  private readonly call: Call;
  private readonly fetcher: PushFetch;

  constructor(options: NotificationsOptions) {
    this.call = options.call;
    // A Buffer is a Uint8Array; the DOM lib types the body of a fetch the narrower way.
    this.fetcher = options.fetch ?? ((url, init) => fetch(url, init as RequestInit));
  }

  /** The tenant's unit as the store holds it now, and the revision this read saw. Nothing is
   *  cached: the unit is the state, and its revision is what a write is compared against. */
  private async load(): Promise<{ state: StoredNotifications; revision: number }> {
    const answer = await this.call<{ unit?: { revision: number; meta: unknown } | null }>(
      'history',
      'load',
      { unitId: NOTIFICATIONS_UNIT },
    );
    const unit = answer.unit ?? null;
    const meta = (unit?.meta ?? null) as Partial<StoredNotifications> | null;
    return {
      revision: unit?.revision ?? 0,
      state: {
        version: 1,
        ...(meta?.vapid === undefined ? {} : { vapid: meta.vapid }),
        destinations: destinationsFrom(meta?.destinations),
      },
    };
  }

  private async save(state: StoredNotifications, expectedRevision: number): Promise<void> {
    await this.call('history', 'save', {
      unitId: NOTIFICATIONS_UNIT,
      meta: state,
      expectedRevision,
    });
  }

  /** Read the unit, edit it, write it back against the revision the read saw. A write the store
   *  refused because the unit moved under it reads again and repeats the edit — the store's
   *  revision is the compare-and-set, so nothing is lost and the answer is the one that was
   *  actually stored. */
  private async change<T>(edit: (state: StoredNotifications) => T): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const { state, revision } = await this.load();
      const result = edit(state);
      try {
        await this.save(state, revision);
        return result;
      } catch (error) {
        if (attempt >= WRITE_ATTEMPTS || !isConflict(error)) throw error;
      }
    }
  }

  /** The pair the tenant signs with, from its unit. It is minted on the first call that finds none;
   *  doing that through `change` means two first calls mint one pair, not two. */
  private async vapidOf(): Promise<{ vapid: VapidKeys; destinations: number }> {
    const { state } = await this.load();
    if (state.vapid !== undefined)
      return { vapid: state.vapid, destinations: state.destinations.length };
    return await this.change((fresh) => {
      fresh.vapid ??= newVapid();
      return { vapid: fresh.vapid, destinations: fresh.destinations.length };
    });
  }

  /** One browser's subscription, as it was minted: a new endpoint becomes a destination, a known one
   *  has its keys refreshed and stays where it is in the list. */
  async add(raw: unknown): Promise<NotificationsView> {
    const subscription = readSubscription(raw);
    if (subscription === null) throw new Error('not a push subscription');
    return await this.change((state) => {
      const known = state.destinations.find((row) => row.endpoint === subscription.endpoint);
      if (known === undefined) {
        state.destinations.push({
          id: destinationId(subscription.endpoint),
          endpoint: subscription.endpoint,
          keys: subscription.keys,
        });
      } else {
        known.keys = subscription.keys;
      }
      return this.viewOf(state);
    });
  }

  /** One destination deleted, by its id (what a page holds) or by the browser's endpoint (what the
   *  browser that is turning itself off still knows). */
  async remove(by: { id?: string; endpoint?: string }): Promise<NotificationsView> {
    const doomed = (row: PushDestination): boolean =>
      by.id !== undefined ? row.id === by.id : row.endpoint === by.endpoint;
    const { state } = await this.load();
    if (!state.destinations.some(doomed)) return this.viewOf(state);
    return await this.change((fresh) => {
      fresh.destinations = fresh.destinations.filter((row) => !doomed(row));
      return this.viewOf(fresh);
    });
  }

  private viewOf(state: StoredNotifications): NotificationsView {
    return {
      destinations: state.destinations.map((row) => ({
        id: row.id,
        host: hostOf(row.endpoint),
      })),
    };
  }

  /** The VAPID public key and how many destinations the tenant has: what `/notifications/key`
   *  answers, and the call webui makes every time a page asks whether it can subscribe. */
  async key(): Promise<{ key: string; destinations: number }> {
    const { vapid, destinations } = await this.vapidOf();
    return { key: vapid.publicKey, destinations };
  }

  /** The reader's browser. The page lives in a sandboxed frame with no service worker and no
   *  Notification permission, so the browser is asked through webui — the node whose document is on
   *  the site's own origin, and the one that holds the shell's channel to it. */
  async browser(action: BrowserAction): Promise<unknown> {
    return await this.call('webui', 'browser_push', { action });
  }

  /** The destinations, by id and host — everything a page needs to draw them. */
  async view(): Promise<NotificationsView> {
    const { state } = await this.load();
    return this.viewOf(state);
  }

  /** Send one message to every destination on the list; an empty list sends nothing. A subscription
   *  the push service says is gone (404 / 410) is dropped; one refusal is one line in the count and
   *  does not stop the rest. The fan-out holds nothing: only the cleanup at the end writes, and it
   *  drops the ids it saw gone, whatever else the list did meanwhile. */
  async send(message: PushMessage): Promise<SendResult> {
    const { state } = await this.load();
    const rows = state.destinations;
    if (rows.length === 0) return { sent: 0, failed: 0, removed: 0 };
    const { vapid } = await this.vapidOf();
    const gone: string[] = [];
    let sent = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        const outcome = await sendPush(
          this.fetcher,
          { endpoint: row.endpoint, keys: row.keys },
          message,
          vapid,
          SUBJECT,
        );
        if (outcome.gone) gone.push(row.id);
        else if (outcome.status >= 200 && outcome.status < 300) sent++;
        else failed++;
      } catch {
        failed++;
      }
    }
    if (gone.length > 0) {
      const drop = new Set(gone);
      await this.change((fresh) => {
        fresh.destinations = fresh.destinations.filter((row) => !drop.has(row.id));
      });
    }
    return { sent, failed, removed: gone.length };
  }
}
