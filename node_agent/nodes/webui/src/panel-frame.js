import { parse } from 'es-module-lexer/js';
// This bootstrap runs only in the opaque sandbox, before the node document is parsed.
(async () => {
  'use strict';
  if (window.origin !== 'null' || parent === window) return;
  const { port1: port, port2 } = new MessageChannel();
  parent.postMessage({ kind: 'node-agent:frame', nonce: location.hash.slice(1), ticket: document.getElementById('panel-data').dataset.ticket }, location.origin, [port2]);
  const pending = new Map(), feeds = new Map();
  let sequence = 0;
  const initial = await new Promise(resolve => { port.onmessage = event => resolve(event.data); });
  const values = new Map(initial.values);
  port.onmessage = ({ data }) => {
    const { type, id } = data;
    if (type === 'reply') {
      const request = pending.get(id);
      pending.delete(id);
      if (data.error) request?.reject(new TypeError('Panel request refused'));
      else request?.resolve(data.result);
    } else if (type === 'locale') {
      window.dispatchEvent(new CustomEvent('node-agent:locale', {detail: data.language}));
    } else if (type === 'denied') {
      const handle = feeds.get(id);
      feeds.delete(id);
      handle?.onerror?.({ type: 'error' });
    } else feeds.get(id)?.['on' + type]?.({ type, data: data.data });
  };
  function request(path, method = 'GET', body) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      port.postMessage({ type: 'fetch', id, path, method, body });
    });
  }
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input, document.baseURI);
    if (url.origin !== location.origin) return nativeFetch(input, options);
    const req = new Request(input, options);
    req.signal.throwIfAborted();
    const result = await request(url.href, req.method, req.method === 'POST' ? await req.text() : undefined);
    req.signal.throwIfAborted();
    return new Response(result.status === 204 ? null : result.body, {
      status: result.status, headers: { 'content-type': result.mime || 'text/plain' },
    });
  };
  window.NodeAgentPanel = {
    connect(url) {
      const id = ++sequence;
      const feed = { close() {
        if (feeds.delete(id)) port.postMessage({ type: 'close', id });
      } };
      feeds.set(id, feed);
      port.postMessage({ type: 'subscribe', id, url: String(url) });
      return feed;
    },
  };
  // Keep the synchronous subset used by drafts and preferences. Real browser storage
  // remains inaccessible. The host chooses the tenant and node prefix, never the caller.
  Object.defineProperty(window, 'localStorage', { value: {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.get(String(key)) ?? null; },
    setItem(key, value) {
      values.set(String(key), String(value));
      port.postMessage({ type: 'storage', key: String(key), value: String(value) });
    },
    removeItem(key) {
      values.delete(String(key));
      port.postMessage({ type: 'storage', key: String(key), value: null });
    },
    clear() { for (const key of values.keys()) this.removeItem(key); },
  } });

  // Cross-origin module loads cannot use the shell's session cookie. Resolve only
  // allowed module and stylesheet URLs via the host. Execute all content here.
  const html = new TextDecoder().decode(Uint8Array.from(atob(document.getElementById('panel-data').textContent), c => c.charCodeAt(0)));
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const base = new URL(doc.querySelector('base[href]')?.getAttribute('href') || location.href, location.href);
  // Assign stable module names before following dependencies. A cycle adds no
  // new work. The browser links and evaluates the graph via the import map.
  const files = new Map();
  const queue = [];
  const imports = Object.create(null);
  function add(input, module = false) {
    const url = new URL(input, base);
    if (url.origin !== location.origin) throw Error('Unsupported resource origin');
    let entry = files.get(url.href);
    if (!entry) {
      entry = { url, name: `panel-module-${files.size}`, module };
      files.set(url.href, entry);
      queue.push(entry);
    }
    return entry.name;
  }
  function moduleText(text, from) {
    const [dependencies] = parse(text);
    let at = 0, result = '';
    for (const {n, s, e, d} of dependencies) {
      if (!n || (!n.startsWith('.') && !n.startsWith('/'))) continue;
      const name = add(new URL(n, from), true);
      result += text.slice(at, s) + (d >= 0 ? JSON.stringify(name) : name);
      at = e;
    }
    return result + text.slice(at);
  }
  const entries = [];
  for (const tag of doc.querySelectorAll('script[src],link[rel="stylesheet"][href]')) {
    const attr = tag.localName === 'script' ? 'src' : 'href';
    const path = tag.getAttribute(attr);
    if (path === '/webui/events-broker.js') { tag.remove(); continue; }
    if (path.startsWith('data:')) continue;
    entries.push({tag,attr,name:add(path, tag.type === 'module')});
  }
  for (const tag of doc.querySelectorAll('script[type="module"]:not([src])')) {
    tag.textContent = moduleText(tag.textContent, base);
  }
  const sdk = ['browser','i18n','i18n-client'].map(id => [id, add(`/sdk/${id}.js`, true)]);
  while (queue.length) {
    await Promise.all(queue.splice(0).map(async ({url, name, module}) => {
      const file = await request(url.href);
      if (file.status !== 200) throw Error('Missing panel resource: ' + url.pathname);
      const text = module ? moduleText(new TextDecoder().decode(file.body), url) : file.body;
      imports[name] = URL.createObjectURL(new Blob([text], { type: file.mime || 'application/octet-stream' }));
    }));
  }
  for (const {tag,attr,name} of entries) tag.setAttribute(attr, imports[name]);
  for (const [id,name] of sdk) imports[`@node-agent/sdk/${id}`] = imports[name];
  const map = doc.createElement('script');
  map.type = 'importmap';
  map.textContent = JSON.stringify({ imports });
  doc.head.prepend(map);
  document.open();
  window.addEventListener('pagehide', event => {
    if (!event.persisted) port.postMessage({ type: 'disconnect' });
  });
  document.write('<!doctype html>' + doc.documentElement.outerHTML);
  document.close();
})().catch(error => {
  document.body.textContent = 'Could not load panel';
  console.error(error);
});
