// The agent page: the tabs of the agents this node runs, the transcript of the one on screen, the
// composer and the usage row. The markup is the markup the page always had — the same class names,
// the same order in the document — because `app.css` is the old sheet; what is new is that React
// keeps the state, so a repaint is a diff and not a rebuild of the log.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { subscribe } from '@node-agent/sdk/browser';
import { NODE, call, renderMarkdown, translator, whenMathReady } from './client.ts';
import {
  accept,
  applyDelta,
  compactTokens,
  railOrder,
  startOf,
  tap,
  type AgentRow,
  type AgentStatus,
  type AskQuestion,
  type Message,
  type StreamState,
  type Taps,
} from './model.ts';
import { SettingsDialog } from './Settings.tsx';
import { iconUrl } from './icon.ts';
import { useGrowText } from './grow.ts';
import { MessageView, Transcript, type NodeDirectory, type NodeRow } from './Transcript.tsx';

const t = translator();

/** Everything one agent's page holds: its window of the transcript, the answer being written, the
 *  state its buttons are drawn from, and the provider rows it last read. */
type Page = {
  name: string;
  topic: string;
  from: number;
  total: number;
  messages: Message[];
  loaded: boolean;
  loading: boolean;
  /** True only while a page before this window is being read: what the line above the log is for. */
  loadingOlder: boolean;
  stream: StreamState | null;
  writing: Message | null;
  status: AgentStatus | null;
  providers: string[];
  activeProvider: string;
  ask: AskQuestion | null;
};

/** What one `history` read answers: a window of the transcript and where it sits in it. */
type HistoryWindow = { from: number; total: number; messages: Message[] };

function pageFor(name: string, topic: string): Page {
  return {
    name,
    topic: topic === '' ? name : topic,
    from: 0,
    total: 0,
    messages: [],
    loaded: false,
    loading: false,
    loadingOlder: false,
    stream: null,
    writing: null,
    status: null,
    providers: [],
    activeProvider: '',
    ask: null,
  };
}

/** The four states, each with the sentence the page has for it. */
const STATE_WORDS: Record<string, string> = {
  idle: 'state.idle',
  generating: 'state.generating',
  tool: 'state.tool',
  stopping: 'state.stopping',
};

function stateWord(state: string | undefined): string {
  return t(STATE_WORDS[state ?? ''] ?? 'state.idle');
}

/** The drawing one row's tab wears, as an `<img src>` value, or '' when it has none. */
function tabIconOf(row: AgentRow | undefined): string {
  return iconUrl(row?.icon);
}

/** The tab's icon: the agent's own, or the main agent's for a sub-agent the model started without
 *  one - every tab has a drawing for the running ring to sit around, and none is a blank square. */
function tabIcon(row: AgentRow, rows: readonly AgentRow[]): string {
  return tabIconOf(row) || tabIconOf(rows[0]);
}

/** The `agent` argument of a call: the main agent is addressed by naming no agent at all, a
 *  sub-agent by the name its row carries. */
function targetArgs(name: string, main: string): { agent?: string } {
  return name === '' || name === main ? {} : { agent: name };
}

/** How near the top (in px) counts as wanting the page before this one. */
const OLDER_AT = 120;

/** How many lines one `history` read asks for, and how far back one load-older step goes. */
const HISTORY_PAGE = 25;

/** What one page keeps, and how long a page nobody is looking at is held: the old sheet's numbers. */
const MAX_PAGE_MESSAGES = 200;
const PAGE_IDLE_TTL_MS = 5 * 60 * 1000;

export function App() {
  const [rows, setRows] = useState<AgentRow[]>([]);
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [current, setCurrent] = useState('');
  const [text, setText] = useState('');
  const [notice, setNotice] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deleting, setDeleting] = useState('');
  const [confirmName, setConfirmName] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [addText, setAddText] = useState('');
  const [adding, setAdding] = useState(false);
  const [sentAsks, setSentAsks] = useState<Record<string, boolean>>({});
  const [timedOutAsks, setTimedOutAsks] = useState<Record<string, boolean>>({});

  const logRef = useRef<HTMLElement | null>(null);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  /** The agent-tab taps counted so far: five quick ones open the settings (`SETTINGS_TAPS`). */
  const tapsRef = useRef<Taps>({ count: 0, since: 0 });

  // The composer opens with what is typed into it, up to the cap the stylesheet gives the box.
  useGrowText(composerRef, text);
  // True between compositionstart and compositionend: the Enter that picks an IME candidate
  // must not send the line.
  const composingRef = useRef(false);
  // Some browsers (Safari) fire the confirming keydown right after compositionend, when
  // isComposing is already false; this timestamp still swallows that Enter.
  const composingEndAtRef = useRef(0);
  const stickRef = useRef(true);
  // A window that is opened lands at its last line instead of travelling there, the way it
  // always has: the flag is spent by the first paint that has a transcript to land on.
  const landRef = useRef(true);
  // A page that was switched to before its history arrived lands when that history first paints.
  const pendingLandRef = useRef('');
  const shownRef = useRef('');
  const pagesRef = useRef<Record<string, Page>>({});
  const rowsRef = useRef<AgentRow[]>([]);
  const currentRef = useRef('');
  // Where the log's height stood when a page before the window was asked for: the boxes that go in
  // above push the reader down by exactly that much, so the line they were reading stays put.
  const anchorRef = useRef<{ name: string; height: number; lines: number } | null>(null);
  // The question whose card should be brought into view as soon as it is drawn: a new one only.
  const askScrollRef = useRef<string | null>(null);
  // When each page was last looked at, for the idle release below (a ref: it moves no render).
  const seenRef = useRef<Record<string, number>>({});
  // The two questions: what holds focus while each is open and where focus goes back to.
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmReturnRef = useRef<HTMLElement | null>(null);
  const addRef = useRef<HTMLDivElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);
  const addReturnRef = useRef<HTMLElement | null>(null);
  rowsRef.current = rows;
  currentRef.current = current;

  // `pagesRef` is the transcript store the async work reads and writes; React state is its shadow.
  // A read answers state that may still be waiting for a render, so two history reads of the same
  // page would append the same lines twice. Patching the ref first makes every caller see the
  // result it has already asked for, the way the old page's plain object did.
  const commitPages = useCallback((next: Record<string, Page>) => {
    pagesRef.current = next;
    setPages(next);
  }, []);

  const patch = useCallback(
    (name: string, change: (page: Page) => Page) => {
      const before = pagesRef.current[name] ?? pageFor(name, name);
      const after = change(before);
      if (after === before) return;
      commitPages({ ...pagesRef.current, [name]: after });
    },
    [commitPages],
  );

  // Let go of the oldest lines once a page is over its cap: only when its reader is at the tail (a
  // page scrolled up into old lines keeps what is around them), no read is out, and no turn is
  // writing in it.
  const trimPage = useCallback(
    (name: string, atTail: boolean) => {
      const page = pagesRef.current[name];
      if (page === undefined || page.messages.length <= MAX_PAGE_MESSAGES) return;
      if (page.loading || page.loadingOlder) return;
      if (page.writing !== null || (page.status?.state ?? 'idle') !== 'idle') return;
      if (name === currentRef.current && !atTail) return;
      const drop = page.messages.length - MAX_PAGE_MESSAGES;
      patch(name, (one) => ({
        ...one,
        messages: one.messages.slice(drop),
        from: one.from + drop,
      }));
    },
    [patch],
  );

  const page = pages[current] ?? pageFor(current, current);
  const status = page.status;
  const phase = status?.state ?? 'idle';
  const busy = phase !== 'idle';

  // Who the main agent is, and how a call names one agent: the row the roster puts first.
  const mainName = useMemo(
    () => railOrder(rows).find((row) => row.parent === null || row.parent === '')?.name ?? NODE,
    [rows],
  );
  const argsFor = useCallback((name: string) => targetArgs(name, mainName), [mainName]);

  // One status read on its way at a time, and one more if anything arrived while it was out. Every
  // stream event asks for the state again; this keeps a fast turn at a read per round trip while
  // still ending on the node's own word (`idle` once the turn is over).
  const statusFlight = useRef<Record<string, boolean>>({});
  const statusAgain = useRef<Record<string, boolean>>({});
  const refreshStatus = useCallback(
    (name: string) => {
      if (statusFlight.current[name] === true) {
        statusAgain.current[name] = true;
        return;
      }
      statusFlight.current[name] = true;
      void (async () => {
        try {
          const more = () => statusAgain.current[name] === true;
          do {
            statusAgain.current[name] = false;
            const reply = await call<AgentStatus>('status', argsFor(name));
            if (reply.ok) patch(name, (page) => ({ ...page, status: reply.value }));
          } while (more());
        } finally {
          statusFlight.current[name] = false;
        }
      })();
    },
    [patch, argsFor],
  );

  // One counter per page: every window read gets a number and only the newest may touch the page. A
  // read asked while another is out replaces it instead of stacking on top of it. An older read
  // joins the current number and is dropped if a window read starts while it is out.
  const loadSeq = useRef<Record<string, number>>({});
  const loadHistory = useCallback(
    async (name: string, mode: 'window' | 'older' = 'window') => {
      const before = pagesRef.current[name];
      if (before === undefined) return;
      if (mode === 'older') {
        if (before.loadingOlder || before.from === 0 || before.messages.length === 0) return;
        const log = logRef.current;
        if (log !== null && name === currentRef.current) {
          // Where the reader is looking now is where they keep looking after the boxes go in above.
          anchorRef.current = { name, height: log.scrollHeight, lines: before.messages.length };
        }
      }
      const version =
        mode === 'window' ? (loadSeq.current[name] ?? 0) + 1 : (loadSeq.current[name] ?? 0);
      if (mode === 'window') {
        loadSeq.current[name] = version;
        anchorRef.current = null;
        patch(name, (page) => ({ ...page, loading: true }));
      } else {
        patch(name, (page) => ({ ...page, loadingOlder: true }));
      }
      const isCurrent = () => loadSeq.current[name] === version;
      const asked =
        mode === 'older'
          ? Math.max(0, before.from - HISTORY_PAGE)
          : before.loaded
            ? before.from + before.messages.length
            : null;

      if (mode === 'older') {
        const reply = await call<HistoryWindow>('history', {
          ...argsFor(name),
          from: asked ?? 0,
          count: HISTORY_PAGE,
        });
        if (!isCurrent()) return;
        if (!reply.ok) {
          patch(name, (page) => ({ ...page, loadingOlder: false }));
          setNotice(reply.error);
          return;
        }
        const window = reply.value;
        patch(name, (page) => {
          // A page before the window that carries nothing new (or the same window again) ends the
          // older side; it must not replace the transcript with nothing.
          if (
            page.messages.length === 0 ||
            window.from >= page.from ||
            window.messages.length === 0
          ) {
            return {
              ...page,
              from: Math.min(page.from, window.from),
              total: window.total,
              loadingOlder: false,
              loaded: true,
            };
          }
          const fresh = window.messages.slice(
            0,
            Math.min(window.messages.length, page.from - window.from),
          );
          return {
            ...page,
            from: window.from,
            total: window.total,
            messages: [...fresh, ...page.messages],
            loadingOlder: false,
            loaded: true,
          };
        });
        return;
      }

      // A window read asks for what the page does not have: `from` follows the lines already drawn,
      // so a turn that adds one line fetches one line instead of a whole window. If the answer ends
      // before `total` (a long gap, a reconnected feed), the next window follows in the same read.
      let askedNow = asked;
      for (let hop = 0; hop < 20; hop += 1) {
        const reply = await call<HistoryWindow>('history', {
          ...argsFor(name),
          ...(askedNow === null ? {} : { from: askedNow }),
          count: HISTORY_PAGE,
        });
        if (!isCurrent()) return;
        if (!reply.ok) {
          patch(name, (page) => ({ ...page, loading: false, loaded: true }));
          setNotice(reply.error);
          return;
        }
        let window = reply.value;
        if (askedNow !== null && window.from !== askedNow) {
          // A window that starts elsewhere is a different transcript (a restarted node) or this page
          // was ahead of the node (a read racing another). Read the newest window from the top and
          // let it replace what the page had, rather than replacing it with nothing.
          const fresh = await call<HistoryWindow>('history', {
            ...argsFor(name),
            count: HISTORY_PAGE,
          });
          if (!isCurrent()) return;
          if (!fresh.ok) {
            patch(name, (page) => ({ ...page, loading: false, loaded: true }));
            setNotice(fresh.error);
            return;
          }
          window = fresh.value;
          patch(name, (page) => ({
            ...page,
            from: window.from,
            total: window.total,
            messages: window.messages,
            loading: false,
            loadingOlder: false,
            loaded: true,
          }));
          return;
        }
        if (askedNow === null) {
          patch(name, (page) => ({
            ...page,
            from: window.from,
            total: window.total,
            messages: window.messages,
            loading: false,
            loadingOlder: false,
            loaded: true,
          }));
          return;
        }
        patch(name, (page) => ({
          ...page,
          total: window.total,
          messages: [...page.messages, ...window.messages],
          loaded: true,
        }));
        const end = window.from + window.messages.length;
        if (end >= window.total || window.messages.length === 0) {
          patch(name, (page) => ({ ...page, loading: false, loadingOlder: false }));
          return;
        }
        askedNow = end;
      }
      patch(name, (page) => ({ ...page, loading: false, loadingOlder: false }));
    },
    [patch, argsFor],
  );

  const refreshAgents = useCallback(async () => {
    const reply = await call<{ agents: AgentRow[] }>('agents', {});
    if (!reply.ok) return;
    const next = Array.isArray(reply.value.agents) ? reply.value.agents : [];
    setRows(next);
    const all = pagesRef.current;
    const merged: Record<string, Page> = {};
    const now = Date.now();
    for (const row of next) {
      const known = all[row.name];
      const seen = seenRef.current[row.name] ?? now;
      const idle =
        known !== undefined && known.writing === null && (known.status?.state ?? 'idle') === 'idle';
      // A page nobody has looked at for a while, with no turn writing in it, is let go: the next
      // visit reads its window again instead of holding an old transcript in memory.
      if (
        known === undefined ||
        (row.name !== currentRef.current && idle && now - seen > PAGE_IDLE_TTL_MS)
      ) {
        merged[row.name] = pageFor(row.name, row.topic);
        seenRef.current[row.name] = now;
        continue;
      }
      merged[row.name] = known.topic === row.topic ? known : { ...known, topic: row.topic };
    }
    commitPages(merged);
    setCurrent((name) => {
      if (name !== '' && next.some((row) => row.name === name)) return name;
      const main = next.find((row) => row.parent === null || row.parent === '') ?? next[0];
      return main?.name ?? '';
    });
  }, [commitPages]);

  // Each node's own drawing and its words for its capabilities, by node name: a tool call reads as
  // the node's icon and the node's own name for the capability it reaches. Read from the directory
  // this node keeps, so a `run-node` child started while the page is open is picked up by a later
  // read (every 30 s, not every poll).
  const [nodeRows, setNodeRows] = useState<NodeDirectory>({});
  const nodeRowsAt = useRef(0);
  const refreshNodeRows = useCallback(async () => {
    const reply = await call<{
      nodes: { name?: string; icon?: string; caps?: Record<string, Record<string, string>> }[];
    }>('nodes', {});
    if (!reply.ok) return;
    const next: Record<string, NodeRow> = {};
    for (const node of reply.value.nodes ?? []) {
      if (typeof node.name !== 'string' || node.name === '') continue;
      const caps: Record<string, Record<string, string>> = {};
      for (const [cap, labels] of Object.entries(node.caps ?? {})) {
        if (labels !== null && typeof labels === 'object') caps[cap] = { ...labels };
      }
      next[node.name] = { icon: typeof node.icon === 'string' ? node.icon : '', caps };
    }
    setNodeRows((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
  }, []);

  const loadProviders = useCallback(
    async (name: string) => {
      const reply = await call<{ providers: { name?: string }[]; active?: string }>('provider', {
        action: 'list',
        ...argsFor(name),
      });
      if (!reply.ok) return;
      const names = (Array.isArray(reply.value.providers) ? reply.value.providers : [])
        .map((row) => (row !== null && typeof row.name === 'string' ? row.name : ''))
        .filter((name) => name !== '');
      patch(name, (page) => ({
        ...page,
        providers: names,
        activeProvider: typeof reply.value.active === 'string' ? reply.value.active : '',
      }));
    },
    [patch, argsFor],
  );

  useEffect(() => {
    void refreshAgents();
    void refreshNodeRows();
    nodeRowsAt.current = Date.now();
    const timer = window.setInterval(() => {
      void refreshAgents();
      if (Date.now() - nodeRowsAt.current > 30_000) {
        nodeRowsAt.current = Date.now();
        void refreshNodeRows();
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [refreshAgents, refreshNodeRows]);

  // The agent on screen is read on first sight: its window, its state and its providers.
  useEffect(() => {
    if (current === '') return;
    const known = pagesRef.current[current];
    if (known === undefined) return;
    if (!known.loaded && !known.loading) void loadHistory(current);
    if (known.status === null) refreshStatus(current);
    if (known.providers.length === 0) void loadProviders(current);
  }, [current, loadHistory, refreshStatus, loadProviders]);

  // One feed for every topic of the family, rebuilt when the roster changes.
  const topicsKey = useMemo(
    () =>
      railOrder(rows)
        .map((row) => row.topic)
        .join('\n'),
    [rows],
  );
  useEffect(() => {
    const topics = topicsKey.split('\n').filter(Boolean);
    if (!topics.length) return;
    return subscribe(
      topics,
      (value, { topic }) => {
        const event = (value ?? {}) as Record<string, unknown>;
        const name = rowsRef.current.find((row) => row.topic === topic)?.name ?? '';
        if (name === '') return;
        const type = typeof event.type === 'string' ? event.type : '';
        if (type === 'stream_start') {
          patch(name, (page) => ({
            ...page,
            stream: startOf(event),
            writing: page.writing ?? { role: 'assistant', content: '' },
          }));
          refreshStatus(name);
          return;
        }
        if (type === 'stream_delta') {
          let gap = false;
          patch(name, (page) => {
            const accepted = accept(page.stream, event as never);
            if (!accepted.apply) {
              gap = true;
              return page;
            }
            return {
              ...page,
              stream: accepted.state,
              writing: applyDelta(page.writing, event as never),
            };
          });
          if (gap) {
            // A frame that does not follow: ask the node where the live stream is and for the line as
            // it stands, then adopt that. Nothing is glued on to a line we did not see whole.
            void (async () => {
              const statusReply = await call<AgentStatus>('status', argsFor(name));
              const live = statusReply.ok ? statusReply.value.stream : null;
              if (live === null || live === undefined) {
                patch(name, (page) => ({ ...page, stream: null, writing: null }));
                void loadHistory(name);
                refreshStatus(name);
                return;
              }
              const reply = await call<{
                stream: {
                  content?: string;
                  reasoning_content?: string;
                  tool_calls?: Message['tool_calls'];
                } | null;
              }>('stream', argsFor(name));
              if (!reply.ok) return;
              if (reply.value.stream === null) {
                patch(name, (page) => ({ ...page, stream: null, writing: null }));
                void loadHistory(name);
                refreshStatus(name);
                return;
              }
              const text = reply.value.stream;
              patch(name, (page) => ({
                ...page,
                stream: { id: live.id, messageId: live.messageId, seq: live.seq },
                writing: {
                  role: 'assistant',
                  content: text.content ?? '',
                  reasoning_content: text.reasoning_content ?? '',
                  tool_calls: text.tool_calls ?? [],
                },
              }));
            })();
          } else {
            refreshStatus(name);
          }
          return;
        }
        if (type === 'stream_end') {
          patch(name, (page) => ({ ...page, stream: null, writing: null }));
          refreshStatus(name);
          void loadHistory(name);
          return;
        }
        if (type === 'ask') {
          const asked = (event.message ?? {}) as AskQuestion;
          if (typeof asked.id === 'string' && asked.id !== '') askScrollRef.current = asked.id;
          patch(name, (page) => ({
            ...page,
            ask: typeof asked.id === 'string' ? asked : null,
          }));
          refreshStatus(name);
          void loadHistory(name);
          return;
        }
        if (type === 'ask_timeout') {
          const asked = (event.message ?? {}) as AskQuestion;
          if (typeof asked.id === 'string' && asked.id !== '') {
            setTimedOutAsks((all) => ({ ...all, [asked.id]: true }));
          }
          patch(name, (page) => (page.ask?.id === asked.id ? { ...page, ask: null } : page));
          void loadHistory(name);
          return;
        }
        void loadHistory(name);
        refreshStatus(name);
        void refreshAgents();
      },
      {
        onOpen: () => {
          // A feed that just opened (or opened again after an outage) may have missed commits: reload
          // every page someone has opened, drop a draft assembled from the old feed, and read the
          // status again so the state word ends on the node's own.
          for (const [name, page] of Object.entries(pagesRef.current)) {
            if (!page.loaded) continue;
            if (page.stream !== null || page.writing !== null) {
              patch(name, (one) => ({ ...one, stream: null, writing: null }));
              refreshStatus(name);
            }
            void loadHistory(name);
          }
          void refreshAgents();
        },
      },
    );
  }, [topicsKey, patch, refreshAgents, refreshStatus, loadHistory, argsFor]);

  // The page opens ready to be typed into: the composer takes the caret, as it always has.
  useEffect(() => {
    composerRef.current?.focus();
  }, []);

  // Follow the tail while the reader is at it: the transcript stays put when they scroll up.
  //
  // This runs before the paint, not after it, and the jump is instant: `following` turns the
  // sheet's smooth scroll off for this one move. Otherwise a page opens at its first line and is
  // then seen sliding down to the last one, and every streamed delta re-aims a scroll that never
  // arrives.
  useLayoutEffect(() => {
    const box = logRef.current;
    if (box === null) return;
    const anchor = anchorRef.current;
    if (anchor !== null && anchor.name === current && page.messages.length !== anchor.lines) {
      anchorRef.current = null;
      const grew = box.scrollHeight - anchor.height;
      if (grew > 0) box.scrollTo({ top: box.scrollTop + grew, behavior: 'instant' });
    }
    if (current !== '') seenRef.current[current] = Date.now();
    const opened = shownRef.current !== current;
    if (opened) pendingLandRef.current = current;
    shownRef.current = current;
    // A page that is opened lands at its last line: now, if its history is already here, and
    // otherwise on the first paint that brings that history in.
    const landed =
      (opened || landRef.current || pendingLandRef.current === current) && page.messages.length > 0;
    if (landed) {
      landRef.current = false;
      pendingLandRef.current = '';
      stickRef.current = true;
    }
    // Whether the reader was at the tail before this paint - a ref kept by `onScroll`, not a
    // measurement taken after the boxes went in. One new line can be taller than the 40px grace,
    // and measuring now would decide the reader had scrolled up and leave the answer off screen.
    const following = stickRef.current;
    box.classList.toggle('following', landed || (page.writing !== null && following));
    // A question that arrives while the reader is somewhere else wins over the usual
    // follow-the-tail; one that arrives while they are already at it is simply the new tail.
    // The move is `instant`, and it is made on the log alone: `scrollIntoView` would also drag the
    // page, or the shell around it, when the log is not the nearest scroller.
    let moved = false;
    const wanted = askScrollRef.current;
    if (wanted !== null) {
      const card = [...box.querySelectorAll<HTMLElement>('.ask')].find(
        (one) => one.dataset.askId === wanted,
      );
      if (card !== undefined) {
        askScrollRef.current = null;
        const rect = card.getBoundingClientRect();
        const frame = box.getBoundingClientRect();
        if (rect.top < frame.top || rect.bottom > frame.bottom) {
          const shift = rect.top < frame.top ? rect.top - frame.top : rect.bottom - frame.bottom;
          box.scrollTo({ top: box.scrollTop + shift, behavior: 'instant' });
          moved = true;
        }
      }
    }
    if (!moved && (landed || following)) {
      box.scrollTo({ top: box.scrollHeight, behavior: 'instant' });
      stickRef.current = true;
    }
    const atTail = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const askOlder =
      !page.loading &&
      !page.loadingOlder &&
      page.from > 0 &&
      box.clientHeight > 0 &&
      box.scrollHeight <= box.clientHeight;
    if (askOlder) {
      void loadHistory(current, 'older');
    }
    // More lines than a page keeps, and the reader is at the tail: let the oldest go.
    if (
      !askOlder &&
      page.messages.length > MAX_PAGE_MESSAGES &&
      page.writing === null &&
      !busy &&
      atTail
    ) {
      trimPage(current, true);
    }
  }, [
    current,
    page.messages,
    page.writing,
    page.ask,
    page.from,
    page.loading,
    page.loadingOlder,
    busy,
    loadHistory,
    trimPage,
  ]);

  // The browser tab wears the agent's own drawing, the same one its tab shows.
  useEffect(() => {
    const link = document.getElementById('favicon') as HTMLLinkElement | null;
    const icon = railOrder(rows).find((row) => row.parent === null || row.parent === '')?.icon;
    if (link === null || typeof icon !== 'string') return;
    if (icon.trim().startsWith('<svg')) {
      link.href = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(icon.trim());
    } else if (icon.trim().startsWith('data:image/')) {
      link.href = icon.trim();
    }
  }, [rows]);

  // Formulas and late fonts make the transcript taller after it was already landed on. The reader
  // who is following the tail should stay at it; one who scrolled up must not be moved.
  const keepTail = useCallback(() => {
    const box = logRef.current;
    if (box === null || !stickRef.current) return;
    box.scrollTo({ top: box.scrollHeight, behavior: 'instant' });
  }, []);

  useEffect(() => {
    whenMathReady(() => {
      commitPages({ ...pagesRef.current });
      keepTail();
    });
    void document.fonts?.ready.then(keepTail);
  }, [commitPages, keepTail]);

  const send = useCallback(async () => {
    const line = text.trim();
    if (line === '' || current === '') return;
    setText('');
    stickRef.current = true;
    const reply = await call('chat_no_wait', {
      msg: { role: 'user', content: line },
      ...argsFor(current),
    });
    if (!reply.ok) {
      setNotice(t('composer.failed', { error: reply.error }));
      setText(line);
      return;
    }
    refreshStatus(current);
    void loadHistory(current);
    composerRef.current?.focus();
  }, [text, current, argsFor, refreshStatus, loadHistory]);

  const stop = useCallback(async () => {
    if (current === '') return;
    const reply = await call<string>('stop', argsFor(current));
    if (!reply.ok) setNotice(reply.error);
    refreshStatus(current);
  }, [current, argsFor, refreshStatus]);

  const answer = useCallback(
    async (id: string, value: string) => {
      if (id === '' || current === '') return;
      setSentAsks((all) => ({ ...all, [id]: true }));
      const reply = await call('answer', { id, answer: value, ...argsFor(current) });
      if (!reply.ok) {
        setNotice(reply.error);
        setSentAsks((all) => ({ ...all, [id]: false }));
        return;
      }
      // The question is no longer waiting on the reader; its card keeps the sent state until the
      // tool result lands in the transcript.
      patch(current, (page) => (page.ask?.id === id ? { ...page, ask: null } : page));
      void loadHistory(current);
    },
    [current, argsFor, loadHistory, patch],
  );

  // Deleting a sub-agent: the red cross on its icon keeps a ring turning until the node answers.
  // One delete at a time, and a refusal leaves the tab where it was and says why.
  const destroy = useCallback(
    async (name: string) => {
      if (deleting !== '') return;
      setDeleting(name);
      const reply = await call('destroy_agent', { name });
      setDeleting('');
      if (!reply.ok) {
        setNotice(t('destroy.failed', { name, reason: reply.error }));
        return;
      }
      setCurrent('');
      await refreshAgents();
      composerRef.current?.focus();
    },
    [deleting, refreshAgents],
  );

  // The plus at the end of the tab row: one line for the main agent saying what a new sub-agent is
  // for. It goes with chat_no_wait like the composer does, so the dialog closes at once and the
  // new tab turns up when the main agent has made the agent.
  const addAgent = useCallback(async () => {
    const ask = addText.trim();
    if (ask === '' || adding) return;
    setAdding(true);
    const reply = await call('chat_no_wait', {
      msg: { role: 'user', content: t('add.message', { text: ask }) },
      priority: 'interpret',
      ...argsFor(mainName),
    });
    setAdding(false);
    if (!reply.ok) {
      setNotice(t('add.failed', { reason: reply.error }));
      return;
    }
    setAddOpen(false);
    setAddText('');
    refreshStatus(mainName);
    if (current === mainName) void loadHistory(mainName);
    composerRef.current?.focus();
  }, [addText, adding, argsFor, current, mainName, refreshStatus, loadHistory]);

  const selectProvider = useCallback(
    async (name: string) => {
      if (name === '' || current === '') return;
      const reply = await call<{ active?: string }>('provider', {
        action: 'select',
        name,
        ...argsFor(current),
      });
      if (!reply.ok) {
        setNotice(t('usage.switchFailed', { error: reply.error }));
        return;
      }
      await loadProviders(current);
    },
    [argsFor, current, loadProviders],
  );

  // The delete question holds focus while it is open: it takes it when it appears (on Cancel, the
  // safe answer), keeps Tab inside its two buttons, closes on Escape, and hands focus back to the
  // red cross that opened it.
  useEffect(() => {
    if (confirmName === '') return;
    confirmCancelRef.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setConfirmName('');
        return;
      }
      if (event.key !== 'Tab') return;
      const root = confirmRef.current;
      if (root === null) return;
      const focusable = [...root.querySelectorAll<HTMLElement>('button:not([disabled])')];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !root.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
      const back = confirmReturnRef.current;
      confirmReturnRef.current = null;
      if (back !== null && back.isConnected) back.focus();
    };
  }, [confirmName]);

  // The new-agent question holds focus like the delete one does: it takes it when it opens, keeps
  // Tab inside its input and two buttons, closes on Escape, and hands focus back to the plus that
  // opened it.
  useEffect(() => {
    if (!addOpen) return;
    addInputRef.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setAddOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const root = addRef.current;
      if (root === null) return;
      const focusable = [
        ...root.querySelectorAll<HTMLElement>('input:not([disabled]), button:not([disabled])'),
      ];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (first === undefined || last === undefined) return;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !root.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('keydown', key);
      const back = addReturnRef.current;
      addReturnRef.current = null;
      if (back !== null && back.isConnected) back.focus();
    };
  }, [addOpen]);

  const ordered = useMemo(() => railOrder(rows), [rows]);
  const usage = status?.usage;
  const queued = Array.isArray(status?.queued) ? status.queued : [];
  const canStop = phase === 'generating' || phase === 'tool' || phase === 'stopping';
  const empty =
    page.loaded && page.messages.length === 0 && page.writing === null && page.ask === null;

  const askCtx = {
    ask: page.ask,
    sent: sentAsks,
    timedOut: timedOutAsks,
    onAnswer: (id: string, choice: string) => void answer(id, choice),
  };

  const onScroll = () => {
    const box = logRef.current;
    if (box === null) return;
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    stickRef.current = atEnd;
    // A reader who scrolls up during a stream keeps the tail still: no snap-back on the next delta.
    box.classList.toggle('following', atEnd && page.writing !== null);
    if (atEnd && page.messages.length > MAX_PAGE_MESSAGES) trimPage(current, true);
    if (box.scrollTop < OLDER_AT && current !== '') {
      const known = pagesRef.current[current];
      if (known !== undefined && known.from > 0 && !known.loading)
        void loadHistory(current, 'older');
    }
  };

  return (
    <>
      <nav className="agents" aria-label={t('tabs.label')} hidden={ordered.length === 0}>
        {ordered.map((row) => {
          const icon = tabIcon(row, ordered);
          const sub = row.parent !== null && row.parent !== '';
          const busy = deleting === row.name;
          return (
            <div
              key={row.name}
              className="agent-tab-wrap"
              data-current={row.name === current ? 'true' : 'false'}
            >
              <button
                type="button"
                className={'agent-tab' + (row.name === current ? ' current' : '')}
                aria-pressed={row.name === current}
                aria-label={t('tabs.entry', { name: row.name, state: stateWord(row.state) })}
                title={t('tabs.entry', { name: row.name, state: stateWord(row.state) })}
                data-busy={row.state === 'idle' ? 'false' : 'true'}
                data-state={row.state}
                onClick={() => {
                  setCurrent(row.name);
                  // Five quick taps on a tab are the way into the agent's settings: the button the
                  // usage row used to carry is kept out of the ordinary page.
                  const step = tap(tapsRef.current, Date.now());
                  tapsRef.current = step.taps;
                  if (step.open) setSettingsOpen(true);
                }}
              >
                {icon === '' ? null : (
                  <span className="agent-icon" aria-hidden="true">
                    <img alt="" src={icon} />
                  </span>
                )}
                <span className="agent-name">{row.name}</span>
              </button>
              {sub ? (
                <button
                  type="button"
                  className="agent-tab-delete"
                  data-deleting={busy ? 'true' : 'false'}
                  aria-label={t('tabs.delete', { name: row.name })}
                  title={t('tabs.delete', { name: row.name })}
                  aria-busy={busy}
                  disabled={deleting !== ''}
                  onClick={(event) => {
                    confirmReturnRef.current = event.currentTarget;
                    setConfirmName(row.name);
                  }}
                >
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <path
                      d="M4.4 4.4 9.6 9.6M9.6 4.4 4.4 9.6"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
              ) : null}
            </div>
          );
        })}
        <button
          type="button"
          className="agent-add"
          aria-label={t('add.open')}
          title={t('add.open')}
          aria-haspopup="dialog"
          onClick={(event) => {
            addReturnRef.current = event.currentTarget;
            setAddText('');
            setAddOpen(true);
          }}
        >
          +
        </button>
      </nav>

      {confirmName === '' ? null : (
        <div
          className="agent-confirm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="agent-confirm-text"
          ref={confirmRef}
        >
          <div className="agent-confirm-card">
            <p id="agent-confirm-text">{t('confirm.delete', { name: confirmName })}</p>
            <div className="agent-confirm-actions">
              <button type="button" ref={confirmCancelRef} onClick={() => setConfirmName('')}>
                {t('confirm.cancel')}
              </button>
              <button
                type="button"
                className="danger"
                onClick={() => {
                  const name = confirmName;
                  setConfirmName('');
                  void destroy(name);
                }}
              >
                {t('confirm.ok')}
              </button>
            </div>
          </div>
        </div>
      )}

      {addOpen ? (
        <div
          className="agent-confirm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="agent-add-title"
          ref={addRef}
        >
          <div className="agent-confirm-card agent-add-card">
            <p id="agent-add-title">{t('add.title')}</p>
            <input
              ref={addInputRef}
              type="text"
              value={addText}
              placeholder={t('add.placeholder')}
              aria-label={t('add.label')}
              onChange={(event) => setAddText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey) return;
                const native = event.nativeEvent;
                if (composingRef.current || native.isComposing || native.keyCode === 229) return;
                if (Date.now() - composingEndAtRef.current < 60) return;
                event.preventDefault();
                void addAgent();
              }}
            />
            <div className="agent-confirm-actions">
              <button type="button" onClick={() => setAddOpen(false)}>
                {t('confirm.cancel')}
              </button>
              <button
                type="button"
                className="primary"
                disabled={addText.trim() === '' || adding}
                onClick={() => void addAgent()}
              >
                {t('add.ok')}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      <div className="pages">
        <div className="agent-page">
          <div className="older-status">
            {page.loadingOlder && page.messages.length > 0 ? t('older.loading') : ''}
          </div>
          <main
            className="log"
            ref={logRef}
            onScroll={onScroll}
            aria-live="polite"
            aria-busy={busy}
          >
            {empty ? (
              <div className="empty">
                <strong>{t('empty.title')}</strong>
                <span>{t('empty.text')}</span>
              </div>
            ) : null}
            <Transcript messages={page.messages} busy={busy} ask={askCtx} nodes={nodeRows} />
            {page.writing === null ? null : (
              <MessageView
                message={page.writing}
                results={new Map()}
                live
                ask={askCtx}
                nodes={nodeRows}
              />
            )}
            {page.writing !== null || !busy ? null : (
              <div className="model-status">{stateWord(phase)}</div>
            )}
          </main>
        </div>
      </div>

      <footer>
        {notice === '' ? null : (
          <div className="notice" role="alert">
            <span>{notice}</span>
            <button type="button" aria-label={t('confirm.cancel')} onClick={() => setNotice('')}>
              ×
            </button>
          </div>
        )}
        {queued.length === 0 ? null : (
          <div className="queue" aria-live="polite">
            {queued.map((message, index) => (
              <div className="queue-item" key={String(index)}>
                <strong>{t('queue.queued')}</strong>
                {message.content ?? ''}
              </div>
            ))}
          </div>
        )}
        <div className="composer">
          <textarea
            ref={composerRef}
            id="text"
            rows={1}
            value={text}
            placeholder={t('composer.placeholder')}
            aria-label={t('composer.label')}
            onChange={(event) => setText(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              composingEndAtRef.current = Date.now();
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey) return;
              const native = event.nativeEvent;
              if (composingRef.current || native.isComposing || native.keyCode === 229) return;
              if (Date.now() - composingEndAtRef.current < 60) return;
              event.preventDefault();
              void send();
            }}
          />
          {/* The send button stays while a turn runs: the node queues the line. Stop joins it. */}
          <button
            type="button"
            className="send"
            title={t('composer.send')}
            aria-label={t('composer.send')}
            onClick={() => void send()}
          >
            ↑
          </button>
          {canStop ? (
            <button
              type="button"
              className="stop"
              title={t('composer.stop')}
              aria-label={t('composer.stop')}
              onClick={() => void stop()}
            >
              ■
            </button>
          ) : null}
        </div>
      </footer>

      <section className="usage-summary" aria-label={t('usage.label')}>
        <span className="usage-counts">
          <span>
            <span>{t('usage.input')}</span>{' '}
            <strong>{usage === undefined ? '—' : compactTokens(usage.prompt_tokens ?? 0)}</strong>
          </span>
          <span>
            <span>{t('usage.output')}</span>{' '}
            <strong>
              {usage === undefined ? '—' : compactTokens(usage.completion_tokens ?? 0)}
            </strong>
          </span>
          <span>
            <span>{t('usage.total')}</span>{' '}
            <strong>{usage === undefined ? '—' : compactTokens(usage.total_tokens ?? 0)}</strong>
          </span>
        </span>
        <span className="usage-provider">
          <select
            id="provider-switch"
            title={t('usage.activeProvider')}
            aria-label={t('usage.activeProvider')}
            value={page.activeProvider}
            disabled={busy || page.providers.length === 0}
            onChange={(event) => void selectProvider(event.target.value)}
          >
            {page.providers.length === 0 ? (
              <option value="">{t('usage.loading')}</option>
            ) : (
              page.providers.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))
            )}
          </select>
        </span>
        <span className="usage-settings">
          <button
            id="settings-open"
            type="button"
            aria-label={t('settings.open')}
            title={t('settings.open')}
            onClick={() => setSettingsOpen(true)}
          >
            ⚙
          </button>
        </span>
      </section>

      {settingsOpen ? (
        <SettingsDialog
          agent={argsFor(current).agent ?? ''}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
    </>
  );
}
