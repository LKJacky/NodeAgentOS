import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Glyph } from './glyph.tsx';

/** The shell knows exactly ONE node name, and this is it: the resident node. */
const RESIDENT = 'agent';
const LAUNCHER = 'launcher';
const KEEP = 'node_agent.left';
const MIN_LEFT = 240;
const ROOM = 320;
const INSTALL = 'node_agent.installed';

/** The row GET /panels returns for one node that declared a `ui` capability. */
type Panel = {
  node: string;
  desc: string;
  presence?: string;
  icon?: string;
  names?: Readonly<Record<string, string>>;
  descs?: Readonly<Record<string, string>>;
};

type Side = 'left' | 'right';

/** All of the shell's cross-component state. The reducer is the one place that changes it, so a
 *  tab closing, a node leaving the bus and a frame reloading cannot disagree with each other. */
type ShellState = {
  panels: Panel[];
  openRight: string[];
  current: string;
  loaded: string;
  viewSrc: string | undefined;
  pinnedCurrent: string;
  viewSide: Side;
  choseSide: boolean;
  offline: boolean;
  onboarding: boolean;
};

type Action =
  | { type: 'panels'; rows: Panel[] }
  | { type: 'open'; node: string }
  | { type: 'close'; node: string }
  | { type: 'activate'; node: string }
  | { type: 'side'; side: Side }
  | { type: 'pinned'; node: string }
  | { type: 'offline'; value: boolean }
  | { type: 'onboarding'; value: boolean };

const INITIAL: ShellState = {
  panels: [],
  openRight: [],
  current: LAUNCHER,
  loaded: '',
  viewSrc: undefined,
  pinnedCurrent: '',
  viewSide: 'left',
  choseSide: false,
  offline: false,
  onboarding: false,
};

function closeOne(state: ShellState, node: string): ShellState {
  const at = state.openRight.indexOf(node);
  if (at < 0) return state;
  const openRight = state.openRight.filter((id) => id !== node);
  if (state.current === node) {
    const neighbour = openRight[at] ?? openRight[at - 1] ?? '';
    if (neighbour === '') {
      return {
        ...state,
        openRight,
        current: LAUNCHER,
        loaded: '',
        viewSrc: 'about:blank',
      };
    }
    return {
      ...state,
      openRight,
      current: neighbour,
      loaded: neighbour,
      viewSrc: `/panel/${encodeURIComponent(neighbour)}`,
    };
  }
  // A page hidden under the launcher is still that page's frame; once its tab is gone, unload it.
  if (state.current === LAUNCHER && state.loaded === node) {
    return { ...state, openRight, loaded: '', viewSrc: 'about:blank' };
  }
  return { ...state, openRight };
}

function reducer(state: ShellState, action: Action): ShellState {
  switch (action.type) {
    case 'panels': {
      let next: ShellState = { ...state, panels: action.rows };
      const known = new Set(action.rows.map((panel) => panel.node));
      for (const node of [...next.openRight]) if (!known.has(node)) next = closeOne(next, node);
      const resident = known.has(RESIDENT);
      next.pinnedCurrent = resident ? RESIDENT : '';
      if (!next.choseSide) {
        next.choseSide = true;
        next.viewSide = resident ? 'left' : 'right';
      }
      return next;
    }
    case 'open': {
      if (action.node === RESIDENT) return state;
      if (!state.panels.some((panel) => panel.node === action.node)) return state;
      const openRight = state.openRight.includes(action.node)
        ? state.openRight
        : [...state.openRight, action.node];
      const loaded = state.loaded === action.node ? state.loaded : action.node;
      const viewSrc =
        state.loaded === action.node ? state.viewSrc : `/panel/${encodeURIComponent(action.node)}`;
      return {
        ...state,
        openRight,
        current: action.node,
        loaded,
        viewSrc,
        viewSide: 'right',
      };
    }
    case 'close':
      return closeOne(state, action.node);
    case 'activate': {
      if (action.node === LAUNCHER) return { ...state, current: LAUNCHER };
      if (action.node === RESIDENT) return state;
      const loaded = state.loaded === action.node ? state.loaded : action.node;
      const viewSrc =
        state.loaded === action.node ? state.viewSrc : `/panel/${encodeURIComponent(action.node)}`;
      return { ...state, current: action.node, loaded, viewSrc };
    }
    case 'side':
      return { ...state, viewSide: action.side };
    case 'pinned':
      return { ...state, pinnedCurrent: action.node };
    case 'offline':
      return { ...state, offline: action.value };
    case 'onboarding':
      return { ...state, onboarding: action.value };
  }
}

function initialLanguage(): string {
  const declared = (globalThis as typeof globalThis & { __NODE_AGENT_LANGUAGE__?: string })
    .__NODE_AGENT_LANGUAGE__;
  if (typeof declared === 'string' && declared.trim() !== '') return declared;
  if (typeof document !== 'undefined' && document.documentElement.lang !== '')
    return document.documentElement.lang;
  return 'en';
}

function translate(key: string, english: string, params?: Record<string, unknown>): string {
  const api = (globalThis as { nodeAgentI18n?: { t?: (key: string, params?: unknown) => string } })
    .nodeAgentI18n;
  const text = api && typeof api.t === 'function' ? api.t(key, params) : null;
  const template = typeof text === 'string' && text !== key ? text : english;
  if (params === null || typeof params !== 'object') return template;
  return template.replace(/\{([^}]+)\}/g, (whole, name: string) => {
    const value = params[name];
    return value === undefined ? whole : String(value);
  });
}

function languageOrder(language: string): string[] {
  return language.toLowerCase().startsWith('zh') ? ['zh-CN', 'cn', 'zh'] : ['en'];
}

function nameOf(panel: Panel, language: string): string {
  const names = panel.names;
  if (names === null || typeof names !== 'object') return panel.node;
  for (const key of languageOrder(language)) {
    const text = names[key];
    if (typeof text === 'string' && text !== '') return text;
  }
  for (const text of Object.values(names)) {
    if (typeof text === 'string' && text !== '') return text;
  }
  return panel.node;
}

function descOf(panel: Panel, language: string): string {
  const descs = panel.descs;
  if (descs === null || typeof descs !== 'object') return panel.desc;
  for (const key of languageOrder(language)) {
    const text = descs[key];
    if (typeof text === 'string' && text !== '') return text;
  }
  for (const text of Object.values(descs)) {
    if (typeof text === 'string' && text !== '') return text;
  }
  return panel.desc;
}

function reveal(item: HTMLElement | null): void {
  if (!item) return;
  for (let strip = item.parentElement; strip; strip = strip.parentElement) {
    const { overflowX } = getComputedStyle(strip);
    if (overflowX !== 'auto' && overflowX !== 'scroll') continue;
    const box = strip.getBoundingClientRect();
    const tab = item.getBoundingClientRect();
    if (tab.left < box.left) strip.scrollLeft -= box.left - tab.left + 8;
    else if (tab.right > box.right) strip.scrollLeft += tab.right - box.right + 8;
    return;
  }
}

function dotTitle(online: boolean): string {
  return online ? translate('chrome.online', 'online') : translate('chrome.offlineDot', 'offline');
}

function Tab({
  panel,
  language,
  selected,
  closable,
  online,
  onSelect,
  onClose,
  innerRef,
}: {
  panel: Panel;
  language: string;
  selected: boolean;
  closable: boolean;
  online: boolean;
  onSelect: () => void;
  onClose?: () => void;
  innerRef?: (element: HTMLDivElement | null) => void;
}) {
  return (
    <div
      ref={innerRef}
      className={selected ? 'tab on' : 'tab'}
      role="tab"
      aria-selected={selected}
      tabIndex={0}
      data-node={panel.node}
      title={descOf(panel, language)}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onSelect();
      }}
    >
      <span className="label">
        <Glyph drawing={panel.icon} />
        {panel.presence ? (
          <i className={online ? 'dot on' : 'dot'} title={dotTitle(online)} />
        ) : null}
        {nameOf(panel, language)}
      </span>
      {closable ? (
        <button
          type="button"
          className="close"
          title={translate('chrome.close', 'Close')}
          aria-label={translate('chrome.closeNode', 'Close {node}', { node: panel.node })}
          onClick={(event) => {
            event.stopPropagation();
            onClose?.();
          }}
        >
          ×
        </button>
      ) : null}
    </div>
  );
}

function LauncherCard({
  panel,
  language,
  open,
  online,
  onOpen,
}: {
  panel: Panel;
  language: string;
  open: boolean;
  online: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      className={open ? 'card on' : 'card'}
      data-node={panel.node}
      title={descOf(panel, language)}
      aria-label={nameOf(panel, language)}
      aria-description={descOf(panel, language)}
      onClick={onOpen}
    >
      <span className="tile">
        <Glyph drawing={panel.icon} />
      </span>
      <span className="name">
        {panel.presence ? (
          <i className={online ? 'dot on' : 'dot'} title={dotTitle(online)} />
        ) : null}
        {nameOf(panel, language)}
      </span>
    </button>
  );
}

export function App() {
  const [state, dispatch] = useReducer(reducer, INITIAL);
  const [language, setLanguage] = useState(initialLanguage);
  const [presence, setPresence] = useState<Record<string, boolean>>({});
  const [installVisible, setInstallVisible] = useState(false);

  const lastKey = useRef('');
  const setupDecision = useRef<Promise<boolean> | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef<HTMLElement>(null);
  const tabBarRef = useRef<HTMLDivElement>(null);
  const launcherTabRef = useRef<HTMLDivElement>(null);
  const pinnedViewRef = useRef<HTMLIFrameElement>(null);
  const viewRef = useRef<HTMLIFrameElement>(null);
  const onboardingFrameRef = useRef<HTMLIFrameElement>(null);
  const tabRefs = useRef(new Map<string, HTMLDivElement | null>());
  const pinnedTabRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const presenceRef = useRef(new Map<string, string>());

  const panelByNode = useMemo(
    () => new Map(state.panels.map((panel) => [panel.node, panel])),
    [state.panels],
  );
  const resident = panelByNode.get(RESIDENT);
  const openPanels = state.openRight
    .map((node) => panelByNode.get(node))
    .filter((panel): panel is Panel => panel !== undefined);
  const launcherPanels = state.panels.filter((panel) => panel.node !== RESIDENT);

  useEffect(() => {
    const onLanguage = (event: Event) => {
      const next = (event as CustomEvent<{ language?: string }>).detail?.language;
      if (typeof next === 'string' && next !== '') setLanguage(next);
    };
    document.addEventListener('node-agent:language', onLanguage);
    const sync = () => {
      const api = (
        globalThis as {
          nodeAgentI18n?: {
            applyResource?: (resource: unknown, root?: Document) => unknown;
            resourceFromDocument?: (root?: Document) => unknown;
            currentLocale?: () => string;
          };
        }
      ).nodeAgentI18n;
      if (api && typeof api.applyResource === 'function') {
        try {
          api.applyResource(api.resourceFromDocument?.() ?? null, document);
        } catch {
          // The resource is an enhancement; an unreadable one leaves the English fallbacks.
        }
      }
      const current = api && typeof api.currentLocale === 'function' ? api.currentLocale() : null;
      if (typeof current === 'string' && current !== '') setLanguage(current);
    };
    sync();
    const timer = window.setTimeout(sync, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('node-agent:language', onLanguage);
    };
  }, []);

  const tellPanels = useCallback(() => {
    for (const frame of [pinnedViewRef.current, viewRef.current]) {
      try {
        frame?.contentWindow?.postMessage({ topic: 'nodes' }, location.origin);
      } catch {
        // A frame that has not loaded yet has nothing to tell; its own load catches up.
      }
    }
  }, []);

  const needsSetup = useCallback((rows: Panel[]): Promise<boolean> => {
    if (setupDecision.current !== null) return setupDecision.current;
    setupDecision.current = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      try {
        const response = await fetch('/call', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tool: 'introduce.status', args: {} }),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`status HTTP ${response.status}`);
        const reply = await response.json();
        if (!reply.ok || typeof reply.value?.initialized !== 'boolean')
          throw new Error(reply.error || 'invalid introduce.status reply');
        if (reply.value.initialized) return false;
        if (!rows.some((row) => row.node === 'introduce'))
          throw new Error('introduce panel is unavailable');
        dispatch({ type: 'onboarding', value: true });
        return true;
      } catch (error) {
        console.warn('[webui] onboarding status unavailable; opening normal UI', error);
        return false;
      } finally {
        clearTimeout(timeout);
      }
    })();
    return setupDecision.current;
  }, []);

  const load = useCallback(async () => {
    let rows: Panel[];
    try {
      const res = await fetch('/panels');
      if (!res.ok) {
        dispatch({ type: 'offline', value: true });
        return;
      }
      ({ panels: rows } = await res.json());
    } catch {
      dispatch({ type: 'offline', value: true });
      return;
    }
    dispatch({ type: 'offline', value: false });
    (
      window as typeof window & {
        NodeAgentEventBroker?: { setPanels?: (rows: Panel[]) => void };
      }
    ).NodeAgentEventBroker?.setPanels?.(rows);
    if (await needsSetup(rows)) return;
    const key = JSON.stringify(rows);
    if (key === lastKey.current) return;
    lastKey.current = key;
    dispatch({ type: 'panels', rows });
  }, [needsSetup]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const broker = (
      window as typeof window & {
        NodeAgentEventBroker?: {
          connect?: (url: string) => {
            onmessage: (() => void) | null;
            onopen: (() => void) | null;
            close?: () => void;
          };
        };
      }
    ).NodeAgentEventBroker;
    const feed = broker?.connect?.('/events?node=bus&topic=nodes');
    if (!feed) return;
    const refresh = () => {
      void load();
      tellPanels();
    };
    feed.onmessage = refresh;
    feed.onopen = refresh;
    return () => {
      feed.close?.();
    };
  }, [load, tellPanels]);

  const callCap = useCallback(async (tool: string) => {
    try {
      const res = await fetch('/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tool, args: {} }),
      });
      return await res.json();
    } catch {
      return { ok: false };
    }
  }, []);

  const pollPresence = useCallback(async () => {
    for (const [node, cap] of presenceRef.current) {
      const reply = await callCap(`${node}.${cap}`);
      const online = !!(reply?.ok && reply.value && reply.value.online === true);
      setPresence((previous) =>
        previous[node] === online ? previous : { ...previous, [node]: online },
      );
    }
  }, [callCap]);

  useEffect(() => {
    const map = new Map<string, string>();
    for (const panel of state.panels) if (panel.presence) map.set(panel.node, panel.presence);
    presenceRef.current = map;
    void pollPresence();
  }, [state.panels, pollPresence]);

  useEffect(() => {
    const timer = setInterval(() => void pollPresence(), 5000);
    return () => clearInterval(timer);
  }, [pollPresence]);

  useEffect(() => {
    for (const id of ['tabs', 'split', 'install', 'offline']) {
      const element = document.getElementById(id) as (HTMLElement & { inert: boolean }) | null;
      if (element) element.inert = state.onboarding;
    }
  }, [state.onboarding]);

  useEffect(() => {
    if (!state.onboarding) return;
    const frame = onboardingFrameRef.current;
    frame?.focus();
    frame?.contentWindow?.focus();
  }, [state.onboarding]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (
        !state.onboarding ||
        event.origin !== location.origin ||
        event.source !== onboardingFrameRef.current?.contentWindow ||
        (event.data as { kind?: string } | null)?.kind !== 'node-agent:setup-complete'
      )
        return;
      location.reload();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [state.onboarding]);

  useEffect(() => {
    const apple = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const installed =
      (navigator as Navigator & { standalone?: boolean }).standalone === true ||
      (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches);
    if (!apple || installed) return;
    try {
      if (localStorage.getItem(INSTALL)) return;
    } catch {
      // Storage refused (private mode): offer it anyway, once per visit.
    }
    setInstallVisible(true);
  }, []);

  const closeInstall = useCallback(() => {
    setInstallVisible(false);
    try {
      localStorage.setItem(INSTALL, '1');
    } catch {
      // Nothing to remember it with: the line comes back next time.
    }
  }, []);

  const setLeft = useCallback((width: number) => {
    const most = Math.max(MIN_LEFT, (splitRef.current?.clientWidth ?? 0) - ROOM);
    const w = Math.round(Math.min(Math.max(width, MIN_LEFT), most));
    document.body.style.setProperty('--left', `${w}px`);
    return w;
  }, []);

  const resetLeft = useCallback(() => {
    document.body.style.removeProperty('--left');
  }, []);

  const keep = useCallback((width: number) => {
    try {
      localStorage.setItem(KEEP, String(width));
    } catch {
      // Private mode cannot write it: then it only lasts for this page.
    }
  }, []);

  useEffect(() => {
    try {
      const kept = Number(localStorage.getItem(KEEP));
      if (Number.isFinite(kept) && kept > 0) setLeft(kept);
    } catch {
      // If it cannot be read, use the default width.
    }
    return () => document.body.classList.remove('dragging');
  }, [setLeft]);

  useEffect(() => {
    const tabBar = tabBarRef.current;
    if (!tabBar) return;
    const onWheel = (event: WheelEvent) => {
      let strip: HTMLElement | null = null;
      for (
        let element = event.target as HTMLElement | null;
        element && element !== tabBar;
        element = element.parentElement
      ) {
        if (element.scrollWidth > element.clientWidth + 1) {
          strip = element;
          break;
        }
      }
      if (!strip) return;
      const step = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (step === 0) return;
      strip.scrollLeft += step;
      event.preventDefault();
    };
    tabBar.addEventListener('wheel', onWheel, { passive: false });
    return () => tabBar.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    if (state.current === LAUNCHER) reveal(launcherTabRef.current);
    else reveal(tabRefs.current.get(state.current) ?? null);
  }, [state.current, state.openRight, state.panels, state.viewSide]);

  useEffect(() => {
    if (state.pinnedCurrent === RESIDENT) reveal(pinnedTabRef.current);
  }, [state.pinnedCurrent, resident]);

  const setTabRef = useCallback(
    (node: string) => (element: HTMLDivElement | null) => {
      if (element) tabRefs.current.set(node, element);
      else tabRefs.current.delete(node);
    },
    [],
  );

  const goHome = useCallback(() => {
    dispatch({ type: 'activate', node: LAUNCHER });
    dispatch({ type: 'side', side: 'right' });
  }, []);

  const open = useCallback((node: string) => {
    dispatch({ type: 'open', node });
  }, []);

  const closeTab = useCallback((node: string) => {
    dispatch({ type: 'close', node });
  }, []);

  const showSide = useCallback((side: Side) => {
    dispatch({ type: 'side', side });
  }, []);

  const pickPinned = useCallback(() => {
    dispatch({ type: 'pinned', node: RESIDENT });
    dispatch({ type: 'side', side: 'left' });
  }, []);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    document.body.classList.add('dragging');
    event.preventDefault();
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current || !splitRef.current) return;
    keep(setLeft(event.clientX - splitRef.current.getBoundingClientRect().left));
  };

  const stopDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    document.body.classList.remove('dragging');
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const onSplitterKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 48 : 16);
    keep(setLeft((pinnedRef.current?.getBoundingClientRect().width ?? 0) + step));
  };

  return (
    <>
      <div className="bar" id="install" hidden={!installVisible}>
        <span>
          {translate('chrome.install', 'Install on the home screen: Share → Add to Home Screen.')}
        </span>
        <button
          id="install-close"
          type="button"
          aria-label={translate('chrome.close', 'Close')}
          onClick={closeInstall}
        >
          ✕
        </button>
      </div>
      <div className="bar" id="offline" hidden={!state.offline}>
        <span>{translate('chrome.offline', 'Offline: cannot reach node_agent.')}</span>
        <button id="retry" type="button" onClick={() => void load()}>
          {translate('chrome.retry', 'Retry')}
        </button>
      </div>
      <div
        className={resident ? 'tabs' : 'tabs no-left'}
        id="tabs"
        data-view={state.viewSide}
        ref={tabBarRef}
      >
        <div className="strips" id="strips">
          <nav
            id="pinned-nav"
            role="tablist"
            aria-label={translate('chrome.pinnedNav', "the left column's pages")}
          >
            {resident ? (
              <Tab
                panel={resident}
                language={language}
                selected={true}
                closable={false}
                online={presence[resident.node] === true}
                onSelect={pickPinned}
                innerRef={(element) => {
                  pinnedTabRef.current = element;
                }}
              />
            ) : null}
          </nav>
          <span className="sep" aria-hidden="true"></span>
          <nav
            id="nav"
            role="tablist"
            aria-label={translate('chrome.nav', "the main area's pages")}
          >
            {openPanels.map((panel) => (
              <Tab
                key={panel.node}
                panel={panel}
                language={language}
                selected={state.current === panel.node}
                closable={true}
                online={presence[panel.node] === true}
                onSelect={() => open(panel.node)}
                onClose={() => closeTab(panel.node)}
                innerRef={setTabRef(panel.node)}
              />
            ))}
          </nav>
        </div>
        <div
          ref={launcherTabRef}
          className={state.current === LAUNCHER ? 'tab launcher on' : 'tab launcher'}
          id="launcher-tab"
          role="tab"
          aria-selected={state.current === LAUNCHER}
          tabIndex={0}
          aria-label={translate('chrome.launcher', 'launcher')}
          title={translate('chrome.launcherTitle', 'Every node with a page')}
          onClick={goHome}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            goHome();
          }}
        >
          <span className="ico" aria-hidden="true"></span>
        </div>
      </div>
      <div className="split" id="split" data-view={state.viewSide} ref={splitRef}>
        <aside id="pinned" ref={pinnedRef} className={resident ? undefined : 'off'}>
          <iframe
            id="pinned-view"
            ref={pinnedViewRef}
            title={translate('chrome.pinnedView', 'Node page')}
            src={
              state.pinnedCurrent !== ''
                ? `/panel/${encodeURIComponent(state.pinnedCurrent)}`
                : state.panels.length === 0
                  ? undefined
                  : 'about:blank'
            }
          />
        </aside>
        <div
          className="splitter"
          id="splitter"
          role="separator"
          aria-orientation="vertical"
          tabIndex={0}
          title={translate('chrome.splitter', 'Drag to resize · double-click to reset')}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={stopDrag}
          onPointerCancel={stopDrag}
          onDoubleClick={resetLeft}
          onKeyDown={onSplitterKeyDown}
        />
        <div className="side">
          <div
            className="launcher"
            id="launcher"
            role="tabpanel"
            aria-label={translate('chrome.launcherPanel', 'the nodes with a page')}
            hidden={state.current !== LAUNCHER}
          >
            <div className="launcher-grid" id="launcher-grid">
              {launcherPanels.map((panel) => (
                <LauncherCard
                  key={panel.node}
                  panel={panel}
                  language={language}
                  open={state.openRight.includes(panel.node)}
                  online={presence[panel.node] === true}
                  onOpen={() => open(panel.node)}
                />
              ))}
            </div>
            <p id="launcher-empty" hidden={launcherPanels.length > 0}>
              {translate(
                'chrome.empty',
                'No node has a page yet: give a node a ui capability and it will.',
              )}
            </p>
          </div>
          <iframe
            id="view"
            ref={viewRef}
            title={translate('chrome.view', 'Node page')}
            hidden={state.current === LAUNCHER}
            src={state.viewSrc}
          />
        </div>
      </div>
      <div
        id="onboarding"
        className="onboarding"
        role="dialog"
        aria-modal="true"
        aria-label={translate('chrome.onboarding', 'Set up NodeAgent')}
        hidden={!state.onboarding}
      >
        <iframe
          id="onboarding-frame"
          ref={onboardingFrameRef}
          title={translate('chrome.onboarding', 'Set up NodeAgent')}
          tabIndex={0}
          src={state.onboarding ? '/panel/introduce?onboarding=1' : undefined}
        />
      </div>
    </>
  );
}
