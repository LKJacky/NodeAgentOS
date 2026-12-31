// The page's ways in and out: the webui's generic POST /call, through which it reaches its own node.
// It knows nothing of timers or permissions; the app asks for one capability at a time.

/** This node's bus name. Whoever started the node chose it, so the page cannot assume "system"; the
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

/** A caught thing as a sentence: an Error's message, else its own text. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
    return { ok: false, error: errorText(error) };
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

/** The language the page is drawn in now, as the SDK's browser half resolved it. */
export function readerLocale(): string {
  const api = (globalThis as { nodeAgentI18n?: { currentLocale?: () => unknown } }).nodeAgentI18n;
  const locale = typeof api?.currentLocale === 'function' ? api.currentLocale() : undefined;
  return typeof locale === 'string' && locale !== '' ? locale : 'en';
}
