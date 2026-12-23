// The page's two ways in and out: the webui's generic POST /call (through which it reaches its own
// node), and one SSE feed per family of agent topics. Neither knows what an agent is.

/** This node's bus name. Whoever started the node chose it, so the page cannot assume "agent"; the
 *  node fills its own name in where it hands the page out, and a page opened unfilled falls back to
 *  the path a panel is served under: /panel/<node>. */
export const NODE: string = (() => {
  const injected =
    typeof window === 'undefined'
      ? undefined
      : (window as unknown as { __NODE_AGENT_NAME__?: unknown }).__NODE_AGENT_NAME__;
  if (typeof injected === 'string' && injected !== '' && !injected.startsWith('__'))
    return injected;
  return typeof location === 'undefined' ? '' : location.pathname.split('/')[2] || '';
})();

export type Reply<T> = { ok: true; value: T } | { ok: false; error: string };

/** One capability of this node, as the webui's /call proxy answers it. A call that never arrived is
 *  an answer like any other: callers read `ok`, and one failure never becomes an uncaught rejection. */
export async function call<T = unknown>(
  cap: string,
  args: Record<string, unknown> = {},
): Promise<Reply<T>> {
  try {
    const res = await fetch('/call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: `${NODE}.${cap}`, args }),
    });
    return (await res.json()) as Reply<T>;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The words the node painted into the page, in the language the reader is in now. Before the SDK's
 *  browser half has run there is no catalog and a key is all there is to show. */
export type Translate = (key: string, params?: Record<string, string | number>) => string;

export function translator(): Translate {
  return (key, params) => {
    const t = (globalThis as { nodeAgentI18n?: { t?: Translate } }).nodeAgentI18n?.t;
    return typeof t === 'function' ? t(key, params) : key;
  };
}

/** An event feed: the shape `NodeAgentEvents.connect` answers, narrowed to what this page uses. */
type Feed = {
  onmessage: ((event: { data: string }) => void) | null;
  onopen?: ((event?: unknown) => void) | null;
  close(): void;
};

type FeedFactory = (url: string) => Feed;

/** One SSE stream for every topic this page follows: HTTP/1.1 browsers allow only a handful of
 *  connections per origin, and a hidden agent's page must stay live without starving /call. */
export function connectFeed(
  topics: readonly string[],
  onEvent: (topic: string, value: unknown) => void,
  onOpen?: () => void,
): (() => void) | null {
  const unique = [...new Set(topics.filter((topic) => topic !== ''))].sort();
  if (unique.length === 0) return null;
  const factory = (globalThis as { NodeAgentEvents?: { connect?: FeedFactory } }).NodeAgentEvents
    ?.connect;
  if (typeof factory !== 'function') return null;
  const url =
    '/events?node=' +
    encodeURIComponent(NODE) +
    unique.map((topic) => '&topic=' + encodeURIComponent(topic)).join('');
  let feed: Feed | null = null;
  try {
    feed = factory(url);
  } catch {
    return null;
  }
  if (feed === null) return null;
  feed.onmessage = (event) => {
    try {
      const envelope = JSON.parse(event.data) as { topic?: unknown; value?: unknown };
      const topic = typeof envelope?.topic === 'string' ? envelope.topic : '';
      if (topic !== '') onEvent(topic, envelope.value);
    } catch {
      // A frame this page cannot read is not a reason to stop reading the rest.
    }
  };
  // Fires on the first open and on every reconnect: a feed that was away may have missed commits.
  if (onOpen !== undefined) feed.onopen = () => onOpen();
  return () => {
    try {
      feed?.close();
    } catch {
      // An already closed feed is closed.
    }
  };
}

/** Markdown, with the page's own formulas: markdown-it and the math plugin are inlined into the
 *  page's head, so the renderer is made once and handed to every message. */
type Markdown = { render(source: string): string };

let renderer: Markdown | null = null;

export function hasMarkdown(): boolean {
  return typeof (globalThis as { markdownit?: unknown }).markdownit === 'function';
}

function markdown(): Markdown {
  if (renderer !== null) return renderer;
  const global = globalThis as {
    markdownit?: (
      options?: Record<string, unknown>,
    ) => Markdown & { use(plugin: unknown): unknown };
    agentMath?: { plugin?: unknown };
  };
  const created = global.markdownit?.({ html: false, linkify: true, breaks: true });
  if (created === undefined) {
    // Not cached: the inlined renderer can arrive after the first paint (a slow head, a script that
    // has not run yet), and a message drawn in that window must still turn into Markdown later.
    return {
      render: (source) => {
        const box = document.createElement('div');
        box.textContent = source == null ? '' : String(source);
        return box.innerHTML.replace(/\n/g, '<br>');
      },
    };
  }
  if (global.agentMath?.plugin !== undefined) created.use(global.agentMath.plugin);
  renderer = created;
  return renderer;
}

/** One message as HTML. Links leave the page; the transcript is not a place to navigate away from. */
export function renderMarkdown(source: string): string {
  let html = '';
  try {
    html = markdown().render(String(source ?? ''));
  } catch {
    html = '';
  }
  return html.replace(/<a /g, '<a target="_blank" rel="noopener noreferrer" ');
}

/** Redraw once the formula renderer is up: a formula drawn before it was ready was drawn as TeX. */
export function whenMathReady(redraw: () => void): void {
  const when = (globalThis as { MathJax?: { startup?: { promise?: Promise<unknown> } } }).MathJax
    ?.startup?.promise;
  if (typeof when?.then !== 'function') return;
  when.then(
    () => redraw(),
    () => {},
  );
}

/** Copying, done inside the click: the Clipboard API where there is one, the document's own copy
 *  where there is not. The fallback is taken synchronously because a user activation is what it needs
 *  and an `await` is what throws it away. `true` means the text left the page. */
export async function copyText(text: string): Promise<boolean> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // A refused permission, an insecure origin: the document's own copy is tried below.
    }
  }
  return copyThroughDocument(text);
}

function copyThroughDocument(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const area = document.createElement('textarea');
  area.className = 'copy-source';
  area.value = text;
  area.setAttribute('readonly', '');
  document.body.append(area);
  let copied = false;
  try {
    area.select();
    copied = document.execCommand('copy') === true;
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
}
