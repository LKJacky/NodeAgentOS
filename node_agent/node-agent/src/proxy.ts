// node-agent: the general proxy — one origin for the page and the bus, optionally one login in front.
//
// serve.ts starts a door by default. NODE_AGENT_ACCESS_TOKEN is optional: with it set, the door asks
// for a token and the upstream needs the cookie (or a bearer token); without it on loopback, the door
// is open.
//
//   GET  /login      the form (inline HTML, so the package carries no extra asset)
//   POST /login      the token; on a match, one HttpOnly cookie holding sha256(token)
//   GET  /healthz    liveness, always open, never proxied
//   GET  /bus        WebSocket upgrade, tunnelled to the bus; the bus checks `?token=` itself
//   everything else  the cookie or `Authorization: Bearer <token>`, then piped to the upstream
//
// This file is the base: one door, one identity. A door with more than one user extends it instead of
// living here — src/proxy_multi_user.ts subclasses `Proxy` and overrides three hooks (`identityFor`,
// `forwardPath`, `routeExtra`). Nothing below knows a user list, a user cookie or a `/user` path.
//
// The cookie never carries the token, comparisons are constant time, `/bus` (WebSocket upgrade; the
// bus authenticates its own token) and `/events` (SSE) are piped rather than buffered, and both
// upstreams are fixed — this cannot become an open proxy. TLS is not here: put your own terminator in front (a reverse proxy, a tunnel, or the
// Caddy of deploy/docker-compose.yml's `public` profile) and set NODE_AGENT_PROXY_SECURE=1 so the
// cookie is marked Secure. One token is one user.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { connect, type AddressInfo, type Socket } from 'node:net';
import {
  createServer,
  request as sendRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';

/** The cookie a successful login hands out. Its value is sha256(token) in hex, never the token. */
export const COOKIE_NAME = 'node_agent_access';

/** How long a login lasts, in seconds (30 days), the same as the gateway's cookie. */
export const COOKIE_MAX_AGE = 2_592_000;

export interface ProxyOptions {
  /** The one token a browser exchanges for the cookie. Empty means the loopback door is open. */
  token?: string;
  /** The stack behind the door: the webui address serve.ts just read off its own log line. */
  upstream: string;
  /** The bus WebSocket behind `/bus`. Defaults to the stack upstream, which is what tests use. */
  bus?: string;
  /** The api_server behind `/v1/*` and `/health`. Unset means those paths stay on the page upstream. */
  api?: string;
  /** Default `127.0.0.1`: the browser is on this host unless a deployment says otherwise. */
  bind?: string;
  /** Default `8080`. `0` asks the OS for a free port, which is what the tests do. */
  port?: number;
  /** `true` marks the cookie `Secure`; set it when TLS terminates in front. Default `false`. */
  secure?: boolean;
  /** The user tenant the door injects upstream. Paired with `userSecret`, never trusted from the browser. */
  user?: string;
  /** The webui's signed-header secret; only the door and the webui know it. */
  userSecret?: string;
}

export interface ProxyHandle {
  /** Where the door listens, `http://<bind>:<port>` — the line serve.ts prints. */
  url: string;
  bind: string;
  /** The port actually bound, which is the requested one except when it was `0`. */
  port: number;
  close(): Promise<void>;
}

/** The identity the door signs onto a request: the tenant the webui verifies, and the shared secret. */
export interface Identity {
  user: string;
  secret: string;
}

/**
 * How a hook refuses a request: the door answers 404 and the upstream never sees it. A subclass throws
 * it when the request named something it cannot map to an identity — never a fallback to a default.
 */
export class UnknownUser extends Error {
  constructor(message = 'no such user') {
    super(message);
    this.name = 'UnknownUser';
  }
}

/**
 * Headers that belong to one connection and must not be forwarded. `cookie` and `host` are handled
 * separately: the browser's cookie is this door's business, not the stack's.
 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const LOGIN_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>node-agent</title>
    <style>
      :root { color-scheme: light dark; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
        background: Canvas;
        color: CanvasText;
      }
      form { width: min(22rem, 90vw); }
      h1 { font-size: 1.1rem; margin: 0 0 0.25rem; }
      p { margin: 0 0 1.25rem; opacity: 0.7; }
      label { display: block; margin-bottom: 0.35rem; }
      input {
        width: 100%;
        box-sizing: border-box;
        padding: 0.6rem 0.7rem;
        border: 1px solid color-mix(in srgb, CanvasText 25%, transparent);
        border-radius: 0.5rem;
        background: Canvas;
        color: inherit;
        font: inherit;
      }
      button {
        margin-top: 0.75rem;
        width: 100%;
        padding: 0.6rem 0.7rem;
        border: 0;
        border-radius: 0.5rem;
        background: color-mix(in srgb, CanvasText 88%, transparent);
        color: Canvas;
        font: inherit;
        font-weight: 600;
        cursor: pointer;
      }
      .error:empty { display: none; }
      .error { margin-top: 0.75rem; color: #c0392b; }
    </style>
  </head>
  <body>
    <form method="post" action="/login">
      <h1>node-agent</h1>
      <p>This stack belongs to one person. Enter its token to open it.</p>
      <label for="token">Token</label>
      <input id="token" name="token" type="password" autocomplete="current-password"
        autofocus required />
      <button type="submit">Open</button>
      <div class="error"><!--error--></div>
    </form>
  </body>
</html>
`;

function page(error = ''): string {
  return LOGIN_PAGE.replace('<!--error-->', error);
}

/** The one comparison both the cookie and the bearer token go through. */
function sameDigest(expected: Buffer, presented: string): boolean {
  const digest = createHash('sha256').update(presented).digest();
  return digest.length === expected.length && timingSafeEqual(digest, expected);
}

function sameHex(expected: Buffer, presentedHex: string): boolean {
  const presented = Buffer.from(presentedHex, 'hex');
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function cookieOf(req: IncomingMessage): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE_NAME) return rest.join('=');
  }
  return '';
}

function bearerOf(req: IncomingMessage): string {
  const header = req.headers.authorization ?? '';
  const [scheme, ...rest] = header.trim().split(/\s+/);
  if (scheme?.toLowerCase() !== 'bearer') return '';
  return rest.join(' ');
}

/** A request may prove itself with the cookie (browsers) or a bearer token (scripts). */
function isAllowed(req: IncomingMessage, expected: Buffer | undefined): boolean {
  if (expected === undefined) return true;
  const cookie = cookieOf(req);
  if (cookie !== '' && sameHex(expected, cookie)) return true;
  const bearer = bearerOf(req);
  return bearer !== '' && sameDigest(expected, bearer);
}

function readBody(req: IncomingMessage, limit = 8_192): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      text += chunk;
      if (text.length > limit) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(text));
    req.on('error', reject);
  });
}

/** Whatever the request carried, the stack behind the door sees only its own headers. */
function forwardHeaders(
  req: IncomingMessage,
  host: string,
  identity?: Identity,
): OutgoingHttpHeaders {
  const named = (req.headers.connection ?? '')
    .split(',')
    .map((one) => one.trim().toLowerCase())
    .filter((one) => one !== '');
  const drop = new Set([...HOP_BY_HOP, ...named, 'cookie', 'host']);
  if (identity !== undefined) {
    // A browser-supplied identity is never trusted; the door replaces both headers below.
    drop.add('x-serve-user');
    drop.add('x-serve-signature');
  }
  const headers: OutgoingHttpHeaders = { host };
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || drop.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  if (identity !== undefined) {
    headers['x-serve-user'] = identity.user;
    headers['x-serve-signature'] = createHmac('sha256', identity.secret)
      .update(identity.user)
      .digest('hex');
  }
  return headers;
}

/** Response headers travel as they are, minus what belongs to this hop, so pipes stay unbuffered. */
function replyHeaders(answer: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(answer.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue;
    headers[name] = value;
  }
  return headers;
}

/** A fixed upstream, parsed once: protocol, address, and the `host` header it expects. */
type Target = {
  protocol: string;
  host: string;
  port: number;
  hostHeader: string;
};

function targetOf(url: URL): Target {
  return {
    protocol: url.protocol,
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80)),
    hostHeader: url.host,
  };
}

/**
 * The door: the login gate, the two fixed upstreams, and byte-for-byte piping in both directions.
 *
 * `start()` listens and `close()` ends it. The class knows one identity (`user` + `userSecret`) and no
 * notion of choosing between users; the three hooks below are where a subclass decides more:
 *
 *   `identityFor(req)`   which identity signs this request (throw `UnknownUser` to refuse it)
 *   `forwardPath(req)`   the request-target the upstream sees (a path prefix may be stripped)
 *   `routeExtra(...)`    extra routes in front of the generic proxy (returns true when answered)
 */
export class Proxy {
  /** sha256 of the login token, or undefined when the loopback door is open. */
  protected readonly expected: Buffer | undefined;
  protected readonly bind: string;
  protected readonly port: number;
  /** `true` means any cookie this door sets must carry `Secure`; a subclass hands one out too. */
  protected readonly secure: boolean;
  /** The page upstream: everything that is not `/bus`, `/healthz`, `/login`, or an API path. */
  protected readonly upstreamTarget: Target;
  /** The bus upstream behind `/bus`; the stack upstream unless a deployment says otherwise. */
  protected readonly busTarget: Target;
  /** The api_server behind `/v1/*` and `/health`, when this deployment runs one. */
  protected readonly apiTarget: Target | undefined;
  /** The one identity this door signs, when it has both a user and a secret. */
  protected readonly identity: Identity | undefined;
  /** Every socket, kept so `close()` can end the long-lived ones (SSE, WebSocket). */
  private readonly sockets = new Set<Socket>();
  private server: Server | undefined;

  constructor(options: ProxyOptions) {
    const token = (options.token ?? '').trim();
    this.expected = token === '' ? undefined : createHash('sha256').update(token).digest();
    this.bind = options.bind?.trim() || '127.0.0.1';
    const loopback = this.bind === '127.0.0.1' || this.bind === '::1' || this.bind === 'localhost';
    if (token === '' && !loopback) {
      throw new Error('NODE_AGENT_ACCESS_TOKEN is required when the door binds outside loopback');
    }
    this.port = options.port ?? 8080;
    this.secure = options.secure === true;
    this.upstreamTarget = targetOf(new URL(options.upstream));
    this.busTarget = targetOf(new URL(options.bus ?? options.upstream));
    this.apiTarget = options.api === undefined ? undefined : targetOf(new URL(options.api));
    this.identity =
      options.user !== undefined &&
      options.user !== '' &&
      options.userSecret !== undefined &&
      options.userSecret !== ''
        ? { user: options.user, secret: options.userSecret }
        : undefined;
  }

  /** Listen. The handle is the line serve.ts prints and the `close()` it calls on shutdown. */
  async start(): Promise<ProxyHandle> {
    const server = createServer((req, res) => {
      this.route(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('bad request\n');
      });
    });
    this.server = server;
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    server.on('upgrade', (req, socket, head) => {
      this.upgrade(req, socket as Socket, head);
    });

    return new Promise<ProxyHandle>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.bind, () => {
        server.removeListener('error', reject);
        const address = server.address() as AddressInfo | null;
        const bound = address?.port ?? this.port;
        const host = this.bind.includes(':') ? `[${this.bind}]` : this.bind;
        resolve({
          url: `http://${host}:${bound}`,
          bind: this.bind,
          port: bound,
          close: () => this.close(),
        });
      });
    });
  }

  /** End every socket, then the listener: an SSE stream never ends on its own. */
  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((done, fail) => {
      server.close((error) => (error === undefined ? done() : fail(error)));
    });
  }

  // ------------------------------------------------------------------ the hooks a subclass fills in

  /**
   * Which identity signs this request. The base answers with the one deployment identity; `undefined`
   * means "serve it, sign nothing", which is the open loopback door. A subclass resolves one per
   * request and throws `UnknownUser` when it cannot — never a fallback to the default identity.
   */
  protected async identityFor(_req: IncomingMessage): Promise<Identity | undefined> {
    return this.identity;
  }

  /**
   * The request-target the upstream sees. It serves both the HTTP proxy and the upgrade tunnel, so a
   * subclass that strips a prefix from the page path cannot forget the WebSocket case.
   */
  protected forwardPath(req: IncomingMessage): string {
    return req.url ?? '/';
  }

  /**
   * Routes a subclass adds between the gate and the generic proxy. Returning `true` means the request
   * is answered; `false` hands it to the generic proxy. Throwing refuses it (see `resolveIdentity`).
   */
  protected async routeExtra(
    _req: IncomingMessage,
    _res: ServerResponse,
    _path: string,
  ): Promise<boolean> {
    return false;
  }

  // ------------------------------------------------------------------------------ shared internals

  /** The gate: cookie (browsers) or bearer token (scripts), constant time. */
  protected allowed(req: IncomingMessage): boolean {
    return isAllowed(req, this.expected);
  }

  /**
   * The one fail-closed rule around `identityFor`: a hook that throws — an unknown user, a mapping
   * that failed — is a 404 here and the upstream is never touched. `null` means the answer is already
   * written; `undefined` means "serve it, sign nothing".
   */
  protected async resolveIdentity(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<Identity | undefined | null> {
    try {
      return await this.identityFor(req);
    } catch {
      this.refuse(req, res);
      return null;
    }
  }

  /** Refuse a request without forwarding it: the status is 404, the upstream sees nothing. */
  protected refuse(req: IncomingMessage, res: ServerResponse, reason = 'no such user'): void {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end(`${reason}\n`);
    req.resume();
  }

  /** Pipe one request to one fixed upstream, with the door's signed identity and unbuffered body. */
  protected proxy(
    req: IncomingMessage,
    res: ServerResponse,
    target: Target = this.upstreamTarget,
    signIdentity = true,
    forwardPath = req.url ?? '/',
    who: Identity | undefined = this.identity,
    extra: OutgoingHttpHeaders = {},
  ): void {
    const outbound = sendRequest(
      {
        protocol: target.protocol,
        host: target.host,
        port: target.port,
        method: req.method,
        path: forwardPath,
        headers: forwardHeaders(req, target.hostHeader, signIdentity ? who : undefined),
      },
      (answer) => {
        const headers = replyHeaders(answer);
        for (const [name, value] of Object.entries(extra)) {
          if (name.toLowerCase() === 'set-cookie') {
            const merged: string[] = [];
            const before = headers[name];
            if (Array.isArray(before)) merged.push(...before.map(String));
            else if (before !== undefined) merged.push(String(before));
            if (Array.isArray(value)) merged.push(...value.map(String));
            else if (value !== undefined) merged.push(String(value));
            headers[name] = merged;
          } else {
            headers[name] = value;
          }
        }
        res.writeHead(answer.statusCode ?? 502, headers);
        // pipe, never buffer: /events is a long-lived connection and must reach the browser as it
        // is written, not when it ends.
        answer.pipe(res);
        answer.on('error', () => res.destroy());
      },
    );
    outbound.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('the stack behind this door is not answering\n');
    });
    res.on('close', () => {
      if (!res.writableFinished) outbound.destroy();
    });
    req.pipe(outbound);
  }

  /** A WebSocket (or any upgrade) is piped byte for byte: the gate is the cookie, not the frames. */
  protected tunnel(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
    target: Target,
    forwardPath = req.url ?? '/',
  ): void {
    const upstreamSocket = connect(target.port, target.host, () => {
      const lines = [`${req.method} ${forwardPath} HTTP/1.1`];
      for (const [name, value] of Object.entries(req.headers)) {
        // The upgrade's own hop-by-hop headers are the protocol here, so only the cookie goes.
        if (name === 'cookie' || name === 'host') continue;
        for (const one of Array.isArray(value) ? value : [value ?? '']) {
          lines.push(`${name}: ${one}`);
        }
      }
      lines.push(`host: ${target.hostHeader}`);
      upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      socket.pipe(upstreamSocket).pipe(socket);
    });
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
    // An upgraded socket is no longer the server's to close, so the pair is closed here.
    socket.on('close', () => upstreamSocket.destroy());
    upstreamSocket.on('close', () => socket.destroy());
  }

  /** One request, in the order the door promises: fixed upstream, login, liveness, gate, proxy. */
  protected async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0] ?? '/';

    // A door, not a proxy: `GET http://elsewhere/` would otherwise be forwarded as written. The
    // client would have to know the token first, but a fixed upstream is the promise here.
    if (path.startsWith('//') || /^https?:/i.test(req.url ?? '')) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('fixed upstream\n');
      req.resume();
      return;
    }
    if (path === '/login') {
      this.login(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('bad request\n');
      });
      return;
    }
    if (path === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('ok\n');
      req.resume();
      return;
    }
    // The API carries its own bearer token; the browser cookie is for the page, not for scripts.
    if (this.apiTarget !== undefined && (path === '/health' || path.startsWith('/v1/'))) {
      const who = await this.resolveIdentity(req, res);
      if (who === null) return;
      this.proxy(req, res, this.apiTarget, true, req.url ?? '/', who);
      return;
    }
    if (!this.allowed(req)) {
      // Browsers get the page; anything else (a script, a fetch) gets the status instead of a
      // redirect it cannot follow.
      if (req.method === 'GET' || req.method === 'HEAD') {
        res.writeHead(303, { location: '/login', 'cache-control': 'no-store' }).end();
      } else {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }).end('unauthorized\n');
      }
      req.resume();
      return;
    }
    if (path === '/bus') {
      res
        .writeHead(426, {
          upgrade: 'websocket',
          connection: 'Upgrade',
          'content-type': 'text/plain',
        })
        .end('websocket upgrade required\n');
      req.resume();
      return;
    }
    // A subclass's own routes sit behind the gate like everything else, and answer before a path is
    // forwarded; a hook that refuses gets the same 404 the identity hook would have given it.
    try {
      if (await this.routeExtra(req, res, path)) return;
    } catch {
      if (!res.headersSent) this.refuse(req, res);
      return;
    }
    const who = await this.resolveIdentity(req, res);
    if (who === null) return;
    this.proxy(req, res, this.upstreamTarget, true, this.forwardPath(req), who);
  }

  /** The login: the form, then the cookie, or a 303 for a door with no token. */
  private async login(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.expected === undefined) {
      res.writeHead(303, { location: '/', 'cache-control': 'no-store' }).end();
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page());
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'GET, HEAD, POST' }).end();
      return;
    }
    const form = new URLSearchParams(await readBody(req));
    if (!sameDigest(this.expected, form.get('token') ?? '')) {
      res
        .writeHead(401, { 'content-type': 'text/html; charset=utf-8' })
        .end(page('That token was not the one.'));
      return;
    }
    const attributes = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${COOKIE_MAX_AGE}`];
    if (this.secure) attributes.push('Secure');
    res
      .writeHead(303, {
        'set-cookie': `${COOKIE_NAME}=${this.expected.toString('hex')}; ${attributes.join('; ')}`,
        location: '/',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      })
      .end('ok\n');
  }

  /** An upgrade is tunnelled to `/bus` or the page, with the same rewrite. `/bus` is not gated by the
   *  page access token: nodes authenticate at the bus with their own token in the query. */
  private upgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    if (path !== '/bus' && !this.allowed(req)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n');
      return;
    }
    this.tunnel(
      req,
      socket,
      head,
      path === '/bus' ? this.busTarget : this.upstreamTarget,
      this.forwardPath(req),
    );
  }
}

/** The compatibility entry: a caller that only wants a handle does not need to name the class. */
export async function startProxy(options: ProxyOptions): Promise<ProxyHandle> {
  return await new Proxy(options).start();
}
