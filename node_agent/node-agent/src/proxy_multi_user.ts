// node-agent: the multi-user door — the base proxy (src/proxy.ts) plus a choice of user per browser.
//
// The base answers with the one identity a deployment configured. This subclass adds the choice:
//
//   GET /user        the runtime's users, links only, no tenant identity of its own
//   GET /user/<id>   select that user: the path becomes the page root, the door signs that user's
//                    tenant onto the request, and an HttpOnly `node_agent_user` cookie remembers it
//
// The cookie may only select a user, never supply one: the door decodes it, maps the name to a tenant
// through `tenant`, and signs the result itself. An unknown user — a `/user/<id>` path or a stale
// cookie — is a 404 and never reaches the upstream; nothing here falls back to the default identity.
// Selecting a user never creates one: `tenant` is expected to throw for a name that does not exist.
//
// Everything else — the login gate, `/healthz`, `/bus`, the streaming proxy, the upgrade tunnel — is the
// base's, which is why this file starts no server of its own.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import {
  COOKIE_MAX_AGE,
  Proxy,
  UnknownUser,
  type Identity,
  type ProxyHandle,
  type ProxyOptions,
} from './proxy.js';

/** The cookie that remembers which user a `/user/<id>` visit selected. Never trusted alone: the
 *  door maps it back to a tenant and signs that tenant itself. */
export const USER_COOKIE_NAME = 'node_agent_user';

export interface ProxyMultiUserOptions extends ProxyOptions {
  /** Map a `/user/<id>` path segment to the tenant digest the webui trusts. Without it a user path
   *  is refused; the fixed `user` above remains the only identity. */
  tenant?: (user: string) => string | Promise<string>;
  /** The users `/user` lists, normally the runtime's sessions. Unset lists nothing. */
  users?: () => string[] | Promise<string[]>;
}

/** A user name that can be a path segment and a cookie value: no slash, no percent, bounded. */
const USER_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * `/user/<id>` and `/user/<id>/` select a user and open its webui root. Deeper paths are not
 * prefixed: the page at the root keeps its own absolute URLs and the cookie carries the choice.
 */
function userPath(req: IncomingMessage): { user: string; path: string } | null {
  const [pathname = '/', query] = (req.url ?? '/').split('?', 2);
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return null;
  const parts = pathname.split('/');
  if (parts[1] !== 'user') return null;
  const user = parts[2] ?? '';
  if (!USER_NAME.test(user)) return null;
  const root = parts.length === 3 || (parts.length === 4 && parts[3] === '');
  if (!root) return null;
  return { user, path: query === undefined ? '/' : `/?${query}` };
}

/** A cookie can only select a user, never supply a tenant: it is decoded here and signed below. */
function userOf(req: IncomingMessage): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== USER_COOKIE_NAME) continue;
    try {
      const user = decodeURIComponent(rest.join('='));
      return USER_NAME.test(user) ? user : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** The cookie a `/user/<id>` visit leaves behind: a name, never a tenant, and HttpOnly like the login. */
function userCookie(user: string, secure: boolean): string {
  const attributes = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${COOKIE_MAX_AGE}`];
  if (secure) attributes.push('Secure');
  return `${USER_COOKIE_NAME}=${encodeURIComponent(user)}; ${attributes.join('; ')}`;
}

/** The link text of a user name; names are already restricted to `[A-Za-z0-9._-]`, escaped anyway. */
function labelOf(user: string): string {
  return user.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * The base door with one identity per request. It adds the three hooks that name a user —
 * `identityFor` (which user signs this request), `forwardPath` (`/user/<id>` is the page root) and
 * `routeExtra` (`/user` and `/user/<id>` themselves) — and touches nothing else the base does.
 */
export class ProxyMultiUser extends Proxy {
  /** The `/user` list source, when a deployment has one. */
  private readonly knownUsers: (() => string[] | Promise<string[]>) | undefined;
  /** The name → tenant map. Without it a user path is refused rather than guessed at. */
  private readonly tenantOf: ((user: string) => string | Promise<string>) | undefined;
  /** The webui's signing secret, when this door signs anything at all. */
  private readonly secret: string | undefined;

  constructor(options: ProxyMultiUserOptions) {
    super(options);
    this.knownUsers = options.users;
    this.tenantOf = options.tenant;
    this.secret =
      options.userSecret === undefined || options.userSecret === ''
        ? undefined
        : options.userSecret;
  }

  /**
   * A request that names a user is served as that user; a request that names nobody keeps the
   * deployment identity. A name that does not map to a tenant refuses the request — the base turns
   * the throw into a 404 and the upstream never sees it.
   */
  protected override async identityFor(req: IncomingMessage): Promise<Identity | undefined> {
    const remembered = userOf(req);
    if (remembered === null) return this.identity;
    const who = await this.tenantIdentity(remembered);
    if (who === undefined) throw new UnknownUser(`no such user: ${remembered}`);
    return who;
  }

  /**
   * `/user/<id>` and `/user/<id>/` are the only form that selects, and the page they serve is the
   * root. The upgrade tunnel asks the same question, so `/bus` and the page websockets follow the
   * same rule as the page itself.
   */
  protected override forwardPath(req: IncomingMessage): string {
    const selected = userPath(req);
    return selected === null ? (req.url ?? '/') : selected.path;
  }

  /** `/user` lists, `/user/<id>` selects; anything else falls through to the base's proxy. */
  protected override async routeExtra(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<boolean> {
    if (path === '/user' || path === '/user/') {
      res
        .writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        .end(await this.userList());
      req.resume();
      return true;
    }

    const selected = userPath(req);
    if (selected === null) return false;

    let who: Identity | undefined;
    try {
      who = await this.tenantIdentity(selected.user);
    } catch {
      who = undefined;
    }
    if (who === undefined) {
      // Fail closed: a selection that cannot be mapped is a 404, not the default identity.
      this.refuse(req, res);
      return true;
    }

    const extra: OutgoingHttpHeaders = { 'set-cookie': userCookie(selected.user, this.secure) };
    this.proxy(req, res, this.upstreamTarget, true, selected.path, who, extra);
    return true;
  }

  /**
   * The tenant digest for a user, or `undefined` when this door cannot sign one at all (no secret, no
   * map, or a map that answered nothing). A `tenant` that throws propagates: that is the 404.
   */
  private async tenantIdentity(user: string): Promise<Identity | undefined> {
    if (this.secret === undefined) return undefined;
    if (this.tenantOf === undefined) return undefined;
    const tenant = await this.tenantOf(user);
    if (typeof tenant !== 'string' || tenant === '') return undefined;
    return { user: tenant, secret: this.secret };
  }

  /** The tiny index at `/user`: links only, no tenant identity of its own. */
  private async userList(): Promise<string> {
    let users: string[] = [];
    try {
      users = (await this.knownUsers?.()) ?? [];
    } catch {
      users = [];
    }
    const rows = users
      .filter((user) => USER_NAME.test(user))
      .map((user) => {
        const href = `/user/${encodeURIComponent(user)}/`;
        return `<li><a href="${href}">${labelOf(user)}</a></li>`;
      })
      .join('');
    return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Users</title><body style="font:16px/1.6 system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>Users</h1>${
      rows === '' ? '<p>No users yet.</p>' : `<ul>${rows}</ul>`
    }</body></html>`;
  }
}

/** The compatibility entry for callers that only want a handle, mirroring `startProxy`. */
export async function startMultiUserProxy(options: ProxyMultiUserOptions): Promise<ProxyHandle> {
  return await new ProxyMultiUser(options).start();
}
