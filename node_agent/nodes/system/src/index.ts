// system: the privileged, long-lived node. Its capabilities are intentionally small; one thing
// outlives a call and is kept per tenant by the host — the scheduler behind add_timer. The Web Push
// destinations and their VAPID pair live in the tenant's own history unit instead.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  Node,
  paintPage,
  labelText,
  loadResource,
  requireBindings,
  type BindingScope,
  type NodeContext,
  type NodeHandlers,
  type OutboundCallEnvelope,
  type ResultEnvelope,
  type ToolArgs,
} from '@node-agent/sdk';
import { Notifications } from './notifications.ts';
import type { PushMessage } from './push.ts';
import { SystemScheduler, type LocaleView, type PermissionView } from './scheduler.ts';

const NODE_ID = 'system';
const PAGE = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
/** This node's own sentences, from the files beside the code: no words of the SDK involved. */
const RESOURCE = loadResource(new URL('./i18n/', import.meta.url));
/** The topic a language change is announced on. A page subscribes to it through the webui's /events. */
const LANGUAGE_TOPIC = 'language';

/** A test can install one scheduler directly, for a context it builds by hand. The entry installs
 *  none: a scheduler belongs to a tenant, and a process does not have just one. */
let active: SystemScheduler | null = null;

export function setSystemScheduler(scheduler: SystemScheduler | null): void {
  active = scheduler;
}

const SCHEDULER_BINDING = 'system-scheduler';

/** What one notification may say: a title or a body is required, `url` may only be a same-origin
 *  path, and each field is cut to what fits one aes128gcm record with room to spare. A click always
 *  opens something: with no `url` (or one that is not a path on this site) it opens the shell. */
export function pushMessageOf(body: Record<string, unknown>): PushMessage {
  const message: PushMessage = {};
  if (typeof body.title === 'string' && body.title.trim() !== '')
    message.title = body.title.slice(0, 120);
  if (typeof body.body === 'string' && body.body !== '') message.body = body.body.slice(0, 600);
  if (typeof body.tag === 'string' && body.tag !== '') message.tag = body.tag.slice(0, 64);
  message.url =
    typeof body.url === 'string' && body.url.startsWith('/') && !body.url.startsWith('//')
      ? body.url.slice(0, 300)
      : '/';
  if (message.title === undefined && message.body === undefined)
    throw new Error('a notification needs a title or a body');
  return message;
}

/** A bound object has the host's lifetime, not a call's: exactly what a timer queue needs. */
function bound(scope: BindingScope): SystemScheduler {
  return new SystemScheduler(
    {
      call: async (call: OutboundCallEnvelope): Promise<ResultEnvelope> => {
        try {
          const value = await scope.call(call.to, call.payload.cap, call.payload.args ?? {});
          return {
            id: randomUUID(),
            type: 'result',
            from: 'system',
            to: 'system',
            replyTo: call.id,
            tenantId: scope.tenantId,
            payload: { ok: true, value },
          };
        } catch (error) {
          return {
            id: randomUUID(),
            type: 'result',
            from: 'system',
            to: 'system',
            replyTo: call.id,
            tenantId: scope.tenantId,
            payload: {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            },
          };
        }
      },
    },
    scope.tenantId,
  );
}

export class SystemNode extends Node {
  readonly handlers: NodeHandlers;

  private readonly scheduler: SystemScheduler;

  /** Web Push for this call: the list lives in the tenant's unit, read and written through this
   *  invocation's context, and nothing is kept between calls. */
  private readonly notifications: Notifications;

  /** A private node is identified by its registration source, never by its manifest. */
  private async isPrivate(target: unknown): Promise<boolean> {
    if (typeof target !== 'string' || target === '') return false;
    const nodes = (await this.ctx.listNodes?.()) ?? [];
    return nodes.some((node) => node.name === target && node.scope === 'private');
  }

  /** A cap whose manifest says `allow_edit_permission: false` is not a table entry. */
  private async assertEditable(target: unknown, cap: unknown): Promise<void> {
    const name = typeof target === 'string' ? target : '';
    const key = typeof cap === 'string' ? cap : '';
    const caps = (await this.ctx.listCapabilities?.(name)) ?? [];
    const found = caps.find((one) => one.cap === key);
    const parameters = found?.parameters as { allow_edit_permission?: unknown } | undefined;
    if (parameters?.allow_edit_permission === false)
      throw new Error(`${name}.${key} does not allow permission edits`);
  }

  /**
   * A changed language is a fact about the user, not about one call: it goes on the bus so every open
   * page can redraw (the SDK's browser half listens on this topic, through the webui's /events).
   */
  private publishLanguage(view: LocaleView): void {
    this.ctx.publish(LANGUAGE_TOPIC, { language: view.language, resolved: view.resolved });
  }

  constructor(ctx: NodeContext) {
    super(ctx);
    // One scheduler per tenant, held by the host: a timer is set in the tenant of the call that set
    // it and must fire there too - its wake reaches that tenant's agent, and its `fire` event is
    // published where the page that set it is listening. `active` is a whole-process scheduler a
    // test installs directly, and it serves its own tenant only: any other tenant binds one of its
    // own rather than storing its timers in a stranger's queue.
    this.scheduler =
      active !== null && active.tenant === ctx.tenantId
        ? active
        : requireBindings(ctx).bind(SCHEDULER_BINDING, (scope) => bound(scope));
    this.notifications = new Notifications({
      call: (node, cap, args) => ctx.call(node, cap, args),
      fetch: (url, init) => ctx.fetch(url, init as RequestInit),
    });
    this.handlers = {
      language: async () => await this.scheduler.language(),
      locale: async () => await this.scheduler.locale(),
      // The one write a first visit makes. The browser says what its user reads; only a profile that
      // has never been chosen takes the answer, and the change is announced exactly once.
      ensure_language: async (args: ToolArgs) => {
        const ensured = await this.scheduler.ensureLanguage(args.browser);
        if (ensured.changed) this.publishLanguage(ensured);
        return ensured;
      },
      timezone: async () => await this.scheduler.timezone(),
      add_timer: async (args: ToolArgs) =>
        await this.scheduler.add(this.ctx.tenantId, this.ctx.from, args),
      setup_language: async ({ language }: ToolArgs) => {
        if (this.ctx.from !== 'introduce' || (language !== 'en' && language !== 'zh-CN'))
          throw new Error('Expected a language from introduce');
        await this.handlers.settings!({ language });
        return { language };
      },
      settings: async (args: ToolArgs) => {
        if (args.language === undefined && args.timezone === undefined)
          return await this.scheduler.profile();
        const before = await this.scheduler.locale();
        const profile = await this.scheduler.updateProfile(args);
        const after = await this.scheduler.locale();
        // Only a language change is news: a timezone is read when it is needed, by whoever needs it.
        if (after.language !== before.language) this.publishLanguage(after);
        return profile;
      },
      timers: async () => await this.scheduler.timers(),
      cancel_timer: async (args: ToolArgs) => await this.scheduler.cancel(args.id),
      authorize: async (args: ToolArgs) => {
        if (this.ctx.from !== 'bus')
          throw new Error('authorize is reserved for the bus permission check');
        return await this.scheduler.authorize(args);
      },
      permissions: async () => {
        const rows: PermissionView[] = [];
        // One language for the whole table: the one the page is drawn in. Labels are display names
        // only — the `target`/`cap`/argument names in the same rows stay what a caller would send.
        const { resolved } = await this.scheduler.locale();
        const seen = new Set<string>();
        const privateNames = new Set<string>();
        const nodes = (await this.ctx.listNodes?.()) ?? [];
        for (const node of nodes) {
          const privateNode = node.scope === 'private';
          if (privateNode) privateNames.add(node.name);
          const caps = (await this.ctx.listCapabilities?.(node.name)) ?? [];
          for (const cap of caps) {
            const rowKey = `${node.name}\u0000${cap.cap}`;
            // authorize is the bus's internal check, never an editable user-facing policy.
            if (node.name === NODE_ID && cap.cap === 'authorize') {
              seen.add(rowKey);
              continue;
            }
            const parameters = cap.parameters as {
              callers?: readonly string[];
              allow_edit_permission?: unknown;
              expose?: unknown;
            };
            // Hidden caps are not table entries, even when their manifest allows edits.
            if (parameters.expose === false) {
              seen.add(rowKey);
              continue;
            }
            // Private node permissions are visible but not editable and never come from an
            // override: they always read as the default allow-all row.
            const callers = privateNode
              ? ['*']
              : Array.isArray(parameters.callers)
                ? parameters.callers
                : ['*'];
            const editable = !privateNode && parameters.allow_edit_permission !== false;
            const row = await this.scheduler.permission(
              node.name,
              cap.cap,
              callers,
              editable,
              true,
              privateNode,
            );
            const nodeLabel = labelText(node.labels?.node, resolved);
            const capLabel = labelText(cap.labels, resolved);
            const argLabels: Record<string, string> = {};
            for (const [arg, labels] of Object.entries(cap.argLabels ?? {})) {
              const text = labelText(labels, resolved);
              if (text !== undefined) argLabels[arg] = text;
            }
            rows.push({
              ...row,
              ...(nodeLabel === undefined ? {} : { nodeLabel }),
              ...(capLabel === undefined ? {} : { capLabel }),
              ...(Object.keys(argLabels).length === 0 ? {} : { argLabels }),
            });
            seen.add(rowKey);
          }
        }
        // Keep saved overrides visible even while their node is offline.
        for (const rule of await this.scheduler.overrides()) {
          if (privateNames.has(rule.target) || seen.has(`${rule.target}\u0000${rule.cap}`))
            continue;
          rows.push(await this.scheduler.permission(rule.target, rule.cap, ['*']));
        }
        return rows.sort((a, b) => a.target.localeCompare(b.target) || a.cap.localeCompare(b.cap));
      },
      set_own_permission: async (args: ToolArgs) => {
        if (await this.isPrivate(this.ctx.from))
          throw new Error('private nodes are not editable through system');
        return await this.scheduler.setPermission(this.ctx.from, args.cap, args.callers);
      },
      clear_own_permission: async (args: ToolArgs) => {
        if (await this.isPrivate(this.ctx.from))
          throw new Error('private nodes are not editable through system');
        return await this.scheduler.clearPermission(this.ctx.from, args.cap);
      },
      set_permission: async (args: ToolArgs) => {
        if (await this.isPrivate(args.target))
          throw new Error('private nodes are not editable through system');
        await this.assertEditable(args.target, args.cap);
        return await this.scheduler.setPermission(args.target, args.cap, args.callers);
      },
      clear_permission: async (args: ToolArgs) => {
        if (await this.isPrivate(args.target))
          throw new Error('private nodes are not editable through system');
        await this.assertEditable(args.target, args.cap);
        return await this.scheduler.clearPermission(args.target, args.cap);
      },
      // Web Push. The destinations are the browsers the page handed over, in the tenant's own
      // unit; who is on the list is the user's, so only the page (webui) and the tenant itself
      // reach it. `push_notification` is the one capability other nodes call.
      notifications: async () => await this.notifications.view(),
      add_notification_destination: async (args: ToolArgs) =>
        await this.notifications.add(args.subscription),
      remove_notification_destination: async (args: ToolArgs) => {
        const id = typeof args.id === 'string' && args.id !== '' ? args.id : undefined;
        const endpoint =
          typeof args.endpoint === 'string' && args.endpoint !== '' ? args.endpoint : undefined;
        if (id === undefined && endpoint === undefined)
          throw new Error('remove_notification_destination wants an id or an endpoint');
        return await this.notifications.remove(id === undefined ? { endpoint } : { id });
      },
      notification_key: async () => {
        // The key is what a browser pins when it subscribes; webui asks for it to hand it on.
        if (this.ctx.from !== 'webui') throw new Error('notification_key answers webui only');
        return await this.notifications.key();
      },
      push_notification: async (args: ToolArgs) =>
        await this.notifications.send(pushMessageOf(args)),
      // This browser's own side of push. The page cannot ask the browser (its frame is sandboxed),
      // so it asks its node, and the node asks webui: the shell there is what the browser answers.
      browser_push: async (args: ToolArgs) => {
        const action = args.action;
        if (action !== 'status' && action !== 'enable' && action !== 'disable')
          throw new Error('browser_push wants action: status, enable or disable');
        return await this.notifications.browser(action);
      },
      ui: async () => await this.page(),
      // The page's own bundle. The shell serves a panel's assets through this capability, so the
      // React build has to be one of them: the names are the ones the build writes and nothing else
      // is readable through here.
      asset: (args: ToolArgs) => {
        const path = typeof args.path === 'string' ? args.path : '';
        const type = ASSET_TYPES[path];
        if (type === undefined) return null;
        return { content: readBundle(path), type, cache: 'no-cache' };
      },
    };
  }

  /**
   * The page's shell document, in the language the user reads.
   *
   * `paintPage` sets `<html lang>` and embeds the resource in the one slot the shell carries — the
   * React app reads the words back out of it, so a switch on the `language` event redraws without a
   * reload — and the boot below carries the settings in force, so the form's first paint already holds
   * them instead of showing the first option for a round trip (see `src/ui/Settings.tsx`).
   */
  private async page(): Promise<string> {
    // This node keeps the language itself, so it does not wait to be told one; `paintPage` writes the
    // words in before the page leaves, so the first paint is already right (see `src/ui.html`).
    const { resolved } = await this.scheduler.locale();
    const { timezone } = await this.scheduler.profile();
    const boot = JSON.stringify({ language: resolved, timezone }).replace(/</g, '\\u003c');
    return paintPage(PAGE, RESOURCE, { language: resolved })
      .replace('__SYSTEM_NODE__', () => NODE_ID)
      .replace('__SYSTEM_BOOT_JSON__', () => boot);
  }
}

/** The files of the page's React build, and the type each is served with. Nothing else is readable
 *  through `asset`: a path not in this table is a 404 for that asset, not a file read. */
const ASSET_TYPES: Readonly<Record<string, string>> = {
  'ui.js': 'text/javascript; charset=utf-8',
  'ui.css': 'text/css; charset=utf-8',
};

/** One file of the page's build. The build writes `dist/`, and a checkout running the sources has no
 *  copy beside them: try the package's own `dist/` first, then this module's folder. */
function readBundle(name: string): string {
  for (const url of [
    new URL(`../dist/${name}`, import.meta.url),
    new URL(`./${name}`, import.meta.url),
  ]) {
    try {
      return readFileSync(url, 'utf8');
    } catch {
      // the next place the build could be
    }
  }
  throw new Error(`the page build has no ${name}: run npm run build`);
}

export default SystemNode;
