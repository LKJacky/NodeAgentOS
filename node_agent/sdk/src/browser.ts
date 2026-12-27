/** One WebUI event from the current panel's node. */
export interface PanelEvent<T = unknown> {
  node: string;
  topic: string;
  from: string;
  value: T;
}

export interface SubscribeOptions {
  /** Called after initial subscription and after each reconnect. Refresh missed state here. */
  onOpen?: () => void;
  /** The shared transport will retry automatically. */
  onError?: () => void;
}

interface Feed {
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  onmessage: ((message: { data: string }) => void) | null;
  close(): void;
}

/** Subscribe to one or more topics on this panel's node. Call the returned function to unsubscribe. */
export function subscribe<T = unknown>(
  topics: string | readonly string[],
  listener: (value: T, event: PanelEvent<T>) => void,
  options: SubscribeOptions = {},
): () => void {
  const path = page.location?.pathname.match(/^\/panel\/([^/]+)/);
  const node = path ? decodeURIComponent(path[1]!) : page.__NODE_AGENT_NAME__;
  if (!node) throw new Error('subscribe requires a NodeAgent WebUI panel');
  return listen(node, topics, listener, options);
}

/** Follow changes to the node list. Panels receive only the shell's invalidation signal. */
export function watchNodes(refresh: () => void): () => void {
  if (window.parent !== window && !('NodeAgentEventBroker' in window)) {
    const changed = (event: MessageEvent) => {
      if (
        event.source === window.parent &&
        event.origin === window.location.origin &&
        event.data?.topic === 'nodes'
      )
        refresh();
    };
    window.addEventListener('message', changed);
    return () => window.removeEventListener('message', changed);
  }
  // A standalone panel loads its initial snapshot itself. Catch up after interruptions.
  let interrupted = false;
  return subscribeSystem('nodes', refresh, {
    onError() {
      interrupted = true;
    },
    onOpen() {
      if (interrupted) refresh();
      interrupted = false;
    },
  });
}

/** WebUI infrastructure feeds. Embedded panels can only follow language changes. */
export function subscribeSystem(
  topic: 'language' | 'nodes',
  listener: (value: unknown, event: PanelEvent) => void,
  options: SubscribeOptions = {},
): () => void {
  if (topic === 'language') return listen('system', topic, listener, options);
  if (topic === 'nodes') return listen('bus', topic, listener, options);
  throw new TypeError('Unknown WebUI infrastructure topic');
}

const page = globalThis as typeof globalThis & {
  location?: { pathname: string };
  __NODE_AGENT_NAME__?: string;
  NodeAgentEvents?: { connect(url: string): Feed };
};

function listen<T>(
  node: string,
  topics: string | readonly string[],
  listener: (value: T, event: PanelEvent<T>) => void,
  options: SubscribeOptions,
): () => void {
  if (!page.NodeAgentEvents) throw new Error('WebUI event client is unavailable');
  const requested = new Set(typeof topics === 'string' ? [topics] : topics);
  if (!requested.size) throw new TypeError('subscribe requires at least one topic');
  const query = new URLSearchParams({ node });
  for (const topic of requested) {
    if (typeof topic !== 'string' || !topic) throw new TypeError('Expected a non-empty topic');
    query.append('topic', topic);
  }
  // The shared client validates feed names and owns reconnection and resubscription.
  const feed = page.NodeAgentEvents.connect(`/events?${query}`);
  feed.onopen = options.onOpen ?? null;
  feed.onerror = options.onError ?? null;
  feed.onmessage = ({ data }) => {
    let event: PanelEvent<T>;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (event?.node === node && requested.has(event.topic) && typeof event.from === 'string') {
      listener(event.value, event);
    }
  };
  return () => {
    if (!feed.onmessage) return;
    feed.onmessage = feed.onopen = feed.onerror = null;
    feed.close();
  };
}
