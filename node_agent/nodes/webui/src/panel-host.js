// Trusted side. No panel HTML or JavaScript is parsed in this document. A new iframe
// gets a new challenge and a private MessagePort. Never treat the origin 'null' as identity.
(() => {
  'use strict';
  const sessions = new Map();
  const tenant = document.querySelector('meta[name="node-agent-event-tenant"]')?.content;
  const assets = new Set(['/sdk/browser.js', '/sdk/i18n.js', '/sdk/i18n-client.js', '/sdk/i18n-resource.js',
    '/webui/events-client.js', '/webui/divkit/client.js', '/webui/divkit/client.css']);
  const account = new Set(['GET /api/account', 'GET /api/connect', 'POST /api/logout', 'POST /api/account/delete']);
  const api = window.NodeAgentEvents;

  /** base64url → the bytes `PushManager.subscribe` wants for `applicationServerKey`; null when the
   *  text is not base64 at all. */
  function applicationKey(text) {
    try {
      const base64 = String(text).replace(/-/g, '+').replace(/_/g, '/');
      const raw = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      return bytes;
    } catch {
      return null;
    }
  }

  /** One JSON POST to this shell's own routes: ok, or the text of the refusal. */
  async function postJson(path, body) {
    const answer = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return answer.ok ? { ok: true } : { ok: false, error: await answer.text() };
  }

  // Browser-side push has to happen here: the page lives in an opaque sandbox, where a service
  // worker and the Notification permission do not exist. It asks, this document asks the browser.
  async function worker() {
    const known = await navigator.serviceWorker.getRegistration('/');
    if (known !== undefined) return known;
    await navigator.serviceWorker.register('/sw.js');
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => setTimeout(() => reject(Error('service worker not ready')), 12000)),
    ]);
  }
  async function enablePush() {
    const permission =
      Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (permission !== 'granted') return { ok: false, error: permission };
    const answer = await fetch('/notifications/key');
    if (!answer.ok) return { ok: false, error: await answer.text() };
    const { key } = await answer.json();
    const bytes = applicationKey(key);
    if (bytes === null) return { ok: false, error: 'no key' };
    const registration = await worker();
    const existing = await registration.pushManager.getSubscription();
    const subscription =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: bytes,
      }));
    return await postJson('/notifications/subscriptions', { subscription: subscription.toJSON() });
  }
  async function disablePush() {
    const registration = await navigator.serviceWorker.getRegistration('/');
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return { ok: true };
    const removed = await postJson('/notifications/remove', { endpoint: subscription.endpoint });
    if (!removed.ok) return removed;
    await subscription.unsubscribe();
    return { ok: true };
  }
  async function push(action) {
    const usable =
      typeof Notification !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      window.isSecureContext;
    if (action === 'status') {
      if (!usable) return { supported: false };
      try {
        const registration = await navigator.serviceWorker.getRegistration('/');
        const subscribed = (await registration?.pushManager.getSubscription()) != null;
        return { supported: true, permission: Notification.permission, subscribed };
      } catch {
        return { supported: false };
      }
    }
    if (!usable) return { ok: false, error: 'unsupported' };
    try {
      if (action === 'enable') return await enablePush();
      if (action === 'disable') return await disablePush();
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    return { ok: false, error: 'unknown action' };
  }

  // The browser's side of `webui.browser_push`: the node asks on this stream, the shell asks the
  // browser and posts the answer back. The page in a panel's frame cannot do this itself — an
  // opaque sandbox has no service worker and no Notification permission of its own.
  const asks = new EventSource('/notifications/browser');
  asks.onmessage = async (event) => {
    let ask;
    try {
      ask = JSON.parse(event.data);
    } catch {
      return;
    }
    if (typeof ask?.id !== 'string' || typeof ask?.action !== 'string') return;
    const reply = await push(ask.action);
    try {
      await postJson('/notifications/browser', { id: ask.id, reply });
    } catch {
      // The node gives up on a silent shell on its own; nothing else to do here.
    }
  };

  function attach(frame, node, port, navigate, ticket) {
    const feeds = new Map();
    const prefix = `node-agent.panel:${JSON.stringify([tenant, node])}:`;
    const values = new Map();
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(prefix)) values.set(key.slice(prefix.length), localStorage.getItem(key));
      }
    } catch { /* Storage may be disabled. */ }
    function close() {
      for (const feed of feeds.values()) feed.close();
      feeds.clear();
      port.close();
      sessions.delete(frame);
    }
    sessions.set(frame, { close, port });
    port.postMessage({ type: 'init', node, values: [...values] });
    function subscribe(id, url) {
      if (!Number.isSafeInteger(id) || feeds.has(id) || feeds.size >= 128) throw Error('invalid subscription');
      const pairs = api.pairs(url);
      if (pairs.some(pair => pair.split(':')[0] !== node)) throw Error('foreign publisher');
      const query = new URLSearchParams();
      for (const pair of pairs) query.append('feed', pair);
      const feed = api.connect('/events?' + query);
      feeds.set(id, feed);
      for (const type of ['open', 'message', 'error']) {
        feed['on' + type] = event => port.postMessage({ type, id, data: event?.data });
      }
    }
    async function request({ path, method, body }) {
      const url = new URL(path, location.href);
      if (url.origin !== location.origin || url.username || url.password) throw Error('invalid URL');
      const file = method === 'GET' && (assets.has(url.pathname) ||
        (url.pathname.startsWith(`/panel/${node}/`) && !/%2f|%5c|%25/i.test(url.pathname)));
      const call = method === 'POST' && url.pathname === '/call';
      const cloud = node === 'introduce' && account.has(`${method} ${url.pathname}`);
      if (!file && !call && !cloud) throw Error('unsupported panel request');
      if (call) {
        const input = JSON.parse(body);
        // Only the trusted frame owner supplies the destination. Never forward panel headers.
        if (typeof input?.tool !== 'string' || input.tool.slice(0, input.tool.lastIndexOf('.')) !== node ||
            !/^[a-zA-Z0-9_-]+$/.test(input.tool.slice(node.length + 1)) || input.tool[node.length] !== '.') {
          return {status: 403, mime: 'application/json', body: new TextEncoder().encode(JSON.stringify({ok: false, error: 'foreign node'})).buffer};
        }
        body = JSON.stringify({tool: input.tool, args: input.args ?? {}});
        url.search = '';
      }
      const response = await fetch(url, {
        method, credentials: 'same-origin', redirect: 'error',
        ...(method === 'POST' ? { body, headers: { 'content-type': 'application/json', ...(call ? {'x-node-agent-panel': `${node}:${ticket}`} : {}) } } : {}),
      });
      return { status: response.status, mime: response.headers.get('content-type'), body: await response.arrayBuffer() };
    }
    port.onmessage = async ({ data }) => {
      if (!data || !frame.isConnected || sessions.get(frame)?.port !== port) return;
      const { type, id, key, value } = data;
      try {
        if (type === 'fetch') {
          const result = await request(data);
          port.postMessage({ type: 'reply', id, result }, [result.body]);
        } else if (type === 'subscribe') subscribe(id, data.url);
        else if (type === 'close') {
          feeds.get(id)?.close();
          feeds.delete(id);
        } else if (type === 'storage' && typeof key === 'string') {
          if (typeof value === 'string') localStorage.setItem(prefix + key, value);
          else if (value === null) localStorage.removeItem(prefix + key);
        } else if (type === 'disconnect') {
          close();
          navigate();
        }
      } catch {
        if (type === 'subscribe') port.postMessage({ type: 'denied', id });
        if (type === 'fetch') port.postMessage({ type: 'reply', id, error: true });
      }
    };
  }

  function mount(frame, src) {
    if (!src || src === 'about:blank') return;
    const url = new URL(src, location.href);
    const node = /^\/panel\/((?:private\.)?[a-zA-Z0-9_-]+)\/?$/.exec(url.pathname)?.[1];
    if (!node || url.origin !== location.origin) return;
    let nonce, visit = 0;

    // Reload via the host to preserve SameSite credentials.
    function navigate() {
      nonce = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
      url.searchParams.set('__visit', String(++visit));
      url.hash = nonce;
      frame.src = url.href;
    }
    url.searchParams.set('__frame', '1');
    const ready = (event) => {
      if (!frame.isConnected) {
        window.removeEventListener('message', ready);
        return;
      }
      if (!nonce || event.source !== frame.contentWindow || event.origin !== 'null' ||
          event.data?.kind !== 'node-agent:frame' || event.data.nonce !== nonce || !event.ports[0]) return;
      nonce = null; // accept each challenge only once
      sessions.get(frame)?.close();
      attach(frame, node, event.ports[0], navigate, event.data.ticket);
    };
    window.addEventListener('message', ready);
    navigate();
    return () => {
      window.removeEventListener('message', ready);
      sessions.get(frame)?.close();
    };
  }
  window.NodeAgentPanelHost = { mount };
  // Send presentation state, never the system event or directory updates.
  function setLocale(language) {
    if (language !== 'en' && language !== 'zh-CN') return;
    for (const { port } of sessions.values()) port.postMessage({ type: 'locale', language });
  }
  document.addEventListener('node-agent:language', event => setLocale(event.detail?.language));
  const standalone = document.querySelector('iframe[data-standalone]');
  if (standalone) {
    mount(standalone, location.href);
    const feed = api.connect('/events?feed=system:language');
    feed.onmessage = ({data}) => setLocale(JSON.parse(data)?.value?.resolved);
  }
})();
