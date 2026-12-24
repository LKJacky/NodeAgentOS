// The transcript, drawn the way the page always drew it: a bubble per message with a small-caps role
// row, a fold per thinking and per round of tool calls, and the reader's own question as a card.
//
// The markup here is the same markup the old page built by hand — the same class names, the same
// nesting — because `app.css` is the old sheet and these rules are what it knows how to draw. React
// owns what the old page kept in `drawn`/`openedThinking`: a box is now a component, and the state
// the reader gave it lives in the component and survives a repaint by itself.
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { copyText, hasMarkdown, renderMarkdown, translator } from './client.ts';
import {
  askOutcome,
  compactTokens,
  foldLevelFor,
  outline,
  responseCut,
  type AskQuestion,
  type Message,
  type OutlinePart,
  type ToolCall,
} from './model.ts';

const t = translator();

/** Markdown, rendered the way the shell's own renderer renders it. */
function Markdown({ source, className }: { source: string; className?: string }) {
  // The renderer is inlined in the page's head and is normally there before the first line is
  // drawn. When it is not — a head still loading, a script that ran late — a line drawn as plain
  // text is redrawn once it arrives instead of staying raw for the life of the page.
  const [ready, setReady] = useState(hasMarkdown);
  useEffect(() => {
    if (ready) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries += 1;
      if (hasMarkdown()) setReady(true);
      else if (tries > 150) window.clearInterval(timer);
    }, 200);
    return () => window.clearInterval(timer);
  }, [ready]);
  const html = useMemo(() => renderMarkdown(source), [source, ready]);
  return (
    <div
      className={className === undefined ? 'markdown' : 'markdown ' + className}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** A long answer folded behind its own summary: the rest of a headingless reply, or one section of
 *  a reply whose headings already say what is in it. Open while it is being written, then closed;
 *  the reader's own click is theirs and a redraw does not undo it. */
function LongFold({
  head = false,
  live,
  summary,
  children,
}: {
  head?: boolean;
  live: boolean;
  summary: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className={head ? 'long head' : 'long'} open={live}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

/** The downward chevron that says there is more below — or, opened, that the rest can go away. */
const CHEVRON = (
  <svg viewBox="0 0 24 24">
    <path
      d="M6 9l6 6 6-6"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** The rest of an answer behind one fold, said without words: closed, the last lines fade under a
 *  soft shadow and a downward chevron says there is more; opened, the rest follows and the chevron
 *  turns up to put it away again. */
function RestFold({
  count,
  live,
  children,
}: {
  count: number;
  live: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(live);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const keepRef = useRef<{ top: number; bottom: boolean } | null>(null);
  // Open while it is being written, then closed once the answer is committed.
  useEffect(() => {
    setOpen(live);
  }, [live]);
  // Closing takes lines out of the middle of the transcript. Left alone the browser keeps the
  // scroll position and everything under the fold jumps up by the height that went away. The line
  // the reader clicked stays where it was on screen instead, and the content below it stays put.
  useLayoutEffect(() => {
    const keep = keepRef.current;
    keepRef.current = null;
    const root = rootRef.current;
    if (keep === null || root === null) return;
    const log = root.closest('main');
    const button = root.querySelector<HTMLElement>('.long-more');
    if (log === null || button === null) return;
    // A reader at the tail stays at the tail; anyone else keeps the fold where they clicked it.
    if (keep.bottom) {
      log.scrollTo({ top: log.scrollHeight, behavior: 'instant' });
      return;
    }
    const shift = button.getBoundingClientRect().top - keep.top;
    if (shift !== 0) log.scrollTo({ top: log.scrollTop + shift, behavior: 'instant' });
  }, [open]);
  const toggle = () => {
    const root = rootRef.current;
    const button = root?.querySelector<HTMLElement>('.long-more') ?? null;
    const log = root?.closest('main') ?? null;
    // Only a close moves the fold; an open lets the new lines fill the space the fold had.
    keepRef.current =
      open && button !== null
        ? {
            top: button.getBoundingClientRect().top,
            bottom: log !== null && log.scrollHeight - log.scrollTop - log.clientHeight < 40,
          }
        : null;
    setOpen((value) => !value);
  };
  return (
    <div ref={rootRef} className={open ? 'long-rest open' : 'long-rest'}>
      {open ? children : null}
      <button
        type="button"
        className="long-more"
        aria-label={t('fold.showRest', { count })}
        aria-expanded={open}
        onClick={toggle}
      >
        {CHEVRON}
      </button>
    </div>
  );
}

/** A system line: literal text, folded when it runs longer than a screenful. */
function SystemText({ source, live }: { source: string; live: boolean }) {
  const cut = responseCut(source);
  if (cut >= source.length) return <div className="plain">{source}</div>;
  const head = source.slice(0, cut);
  const hidden = source.slice(cut);
  return (
    <>
      {head.trim() === '' ? null : <div className="plain">{head}</div>}
      <RestFold count={hidden.length} live={live}>
        <div className="plain">{hidden}</div>
      </RestFold>
    </>
  );
}

/** A reply drawn from its outline: every section at foldLevel or deeper keeps its heading on screen
 *  and folds its own prose, which unfolds again, folded the same way, when the reader opens it. */
function OutlineView({
  parts,
  foldLevel,
  live,
}: {
  parts: OutlinePart[];
  foldLevel: number;
  live: boolean;
}) {
  return (
    <>
      {parts.map((part, index) => {
        if ('text' in part) {
          const chunk = part.text.join('\n');
          return chunk.trim() === '' ? null : <Markdown key={String(index)} source={chunk} />;
        }
        const { level, heading, parts: inner } = part.section;
        const title = <Markdown source={'#'.repeat(level) + ' ' + heading} />;
        if (level >= foldLevel) {
          return (
            <LongFold key={String(index)} head live={live} summary={title}>
              <OutlineView parts={inner} foldLevel={foldLevel} live={false} />
            </LongFold>
          );
        }
        return (
          <Fragment key={String(index)}>
            {title}
            <OutlineView parts={inner} foldLevel={foldLevel} live={live} />
          </Fragment>
        );
      })}
    </>
  );
}

/** An assistant answer, with the long ones folded the way the page has always folded them: by its
 *  headings when it has them, otherwise after a screenful of prose. */
function Response({ source, live }: { source: string; live: boolean }) {
  const text = source ?? '';
  const tree = useMemo(() => outline(text), [text]);
  const sections = tree.parts.some((part) => 'section' in part);
  const foldLevel = useMemo(() => (sections ? foldLevelFor(tree.parts) : null), [sections, tree]);
  if (sections) {
    if (foldLevel === null) return <Markdown source={text} />;
    return <OutlineView parts={tree.parts} foldLevel={foldLevel} live={live} />;
  }
  const cut = responseCut(text);
  if (cut >= text.length) return <Markdown source={text} />;
  const head = text.slice(0, cut);
  return (
    <>
      {head.trim() === '' ? null : <Markdown source={head} />}
      <RestFold count={text.length - cut} live={live}>
        <Markdown source={text.slice(cut)} />
      </RestFold>
    </>
  );
}

/** The one-line hint a closed thinking shows: its first non-empty line, whitespace flattened. */
function thinkingPreview(text: string): string {
  const first = text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find((line) => line !== '');
  if (first === undefined) return '';
  return first.length > 100 ? first.slice(0, 100).trimEnd() + '…' : first;
}

function tokenLine(message: Message): string {
  const usage = message.usage;
  if (usage === undefined || usage === null) return '';
  const input = usage.prompt_tokens ?? 0;
  const output = usage.completion_tokens ?? 0;
  const total = usage.total_tokens ?? input + output;
  if (input === 0 && output === 0 && total === 0) return '';
  return t('msg.usage', {
    input: compactTokens(input),
    output: compactTokens(output),
    total: compactTokens(total),
  });
}

/** When a message finished, in the reader's own clock, plus how long its round took. */
function committedAt(message: Message): string {
  if (message.at === undefined || message.at === null) return '';
  const at = new Date(message.at);
  if (Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const took =
    typeof message.took_ms === 'number' && message.took_ms >= 0
      ? t('msg.took', { seconds: (message.took_ms / 1000).toFixed(1) })
      : '';
  return time + took;
}

/** The copy mark, the tick and the cross: the old page's three inline drawings, kept as they were. */
const COPY_MARK = (
  <svg className="copy-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <rect x="9" y="8.5" width="11.5" height="11.5" rx="2.6" />
    <path d="M6.5 15.5H5.4A2.4 2.4 0 0 1 3 13.1V5.4A2.4 2.4 0 0 1 5.4 3h7.7a2.4 2.4 0 0 1 2.4 2.4v1.1" />
  </svg>
);

const OK_MARK = (
  <svg className="copy-ok" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M5 12.5 10 17.5 19 6.5" />
  </svg>
);

const NO_MARK = (
  <svg className="copy-no" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M6 6 18 18M18 6 6 18" />
  </svg>
);

/** One quiet button under the text it copies, answering with a shape rather than a word. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<'copy' | 'copied' | 'failed'>('copy');

  useEffect(() => {
    if (state === 'copy') return;
    const timer = window.setTimeout(() => setState('copy'), 1000);
    return () => window.clearTimeout(timer);
  }, [state]);

  return (
    <button
      type="button"
      className="copy"
      data-state={state}
      aria-label={label}
      title={label}
      onClick={() => {
        void copyText(text).then((copied) => setState(copied ? 'copied' : 'failed'));
      }}
    >
      {COPY_MARK}
      {OK_MARK}
      {NO_MARK}
    </button>
  );
}

/** The role of a line, and what the turn behind it cost: `AGENT` and its token counts on one row. */
// What a node puts at the head of the message it pushes into the conversation: `FROM: <sender>,
// TIME: <stamp>` on one line, a blank line, then what was said. It is the envelope, not the message,
// and only its exact shape at the very start of a user message counts: a line that merely quotes
// `FROM:` stays as written, and an assistant or tool message is never searched at all.
const PUSH_META =
  /^FROM:[ \t]*([^\n]{1,200}?)[ \t]*,[ \t]*TIME:[ \t]*([0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?[ \t]*UTC[+-][0-9]{2}:[0-9]{2})[ \t]*\r?\n(?:[ \t]*\r?\n)+/;

/** A pushed message split into its envelope and its body, or `null` for one that carries none. */
function splitPushMeta(content: string): { from: string; time: string; body: string } | null {
  const match = PUSH_META.exec(content);
  if (match === null) return null;
  return { from: match[1] ?? '', time: match[2] ?? '', body: content.slice(match[0].length) };
}

/** A round of tool calls carries no role label in the transcript: a short thin rule over it is what
 *  sets one model round apart from the next, quieter than a word and the same in every language. */
function RoleRule() {
  return <div className="role-rule" aria-hidden="true" />;
}

/** The role row: the name of the line and, when a node pushed it, who. */
function RoleLine({
  label,
  from = null,
}: {
  label: string;
  from?: { from: string; time: string } | null;
}) {
  return (
    <div className="role">
      {label}
      {from === null ? null : (
        <span className="from" title={from.time}>
          {t('msg.from', { from: from.from })}
        </span>
      )}
    </div>
  );
}

/** The end of a box: the message's own facts on the left — when it finished, what it cost — and the
 *  way to copy it on the right. */
function Foot({ message, text, label }: { message: Message | null; text: string; label: string }) {
  const time = message === null ? '' : committedAt(message);
  const usage = message === null ? '' : tokenLine(message);
  if (time === '' && usage === '' && text.trim() === '') return null;
  return (
    <div className="msg-foot">
      {time === '' ? null : <div className="msg-time">{time}</div>}
      {usage === '' ? null : <div className="token-usage">{usage}</div>}
      {text.trim() === '' ? null : <CopyButton text={text} label={label} />}
    </div>
  );
}

/** The mark a thinking fold wears: two four-point sparks, one large and one small — the same 14px
 *  box as a node's icon and drawn in `currentColor`, so it speaks in the fold's muted voice. */
const THINK_MARK = (
  <span className="fold-icon" aria-hidden="true">
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinejoin="round"
    >
      <path d="M10.5 4.5 12.2 9.3 17 11l-4.8 1.7L10.5 17.5 8.8 12.7 4 11l4.8-1.7Z" />
      <path
        d="M18 14.8 18.7 16.5 20.4 17.2 18.7 17.9 18 19.6 17.3 17.9 15.6 17.2 17.3 16.5Z"
        fill="currentColor"
        stroke="none"
      />
    </svg>
  </span>
);

/** A reasoning model's thinking: plain text, folded to its first line, open while it is written. */
function Thinking({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(live);
  // A fold opened by hand is the reader's; a stream's own draft opens and closes with it.
  useEffect(() => {
    if (live) setOpen(true);
  }, [live]);
  const preview = thinkingPreview(text);
  return (
    <details
      className="think"
      open={open}
      onToggle={(event) => setOpen((event.target as HTMLDetailsElement).open)}
    >
      <summary>
        <span className="fold-label">{t('fold.thinking')}</span>
        {THINK_MARK}
        {preview === '' ? null : <span className="fold-preview">{preview}</span>}
      </summary>
      <div className="plain">{text}</div>
      <Foot message={null} text={text} label={t('copy.thinking')} />
    </details>
  );
}

/** The icon a node's manifest carries, as far as the page will draw it: one inline `<svg>` with no
 *  script or event handler. Anything else is not a drawing and the fold shows only its words. */
function drawableIcon(icon: string | undefined): string {
  const drawing = (icon ?? '').trim();
  if (!drawing.startsWith('<svg') || /<script|on\w+\s*=|javascript:/i.test(drawing)) return '';
  return drawing;
}

/** A fold's heading: the small-caps label, then what the fold is about. A tool call addressed to a
 *  node puts that node's own icon between the label and the capability it names. */
function FoldHeading({ label, detail, icon }: { label: string; detail?: string; icon?: string }) {
  const drawing = drawableIcon(icon);
  return (
    <summary>
      <span className="fold-label">{label}</span>
      {drawing === '' ? null : (
        <span
          className="fold-icon"
          aria-hidden="true"
          dangerouslySetInnerHTML={{ __html: drawing }}
        />
      )}
      {detail === undefined || detail === '' ? null : (
        <span className="fold-preview">{detail}</span>
      )}
    </summary>
  );
}

/** One named section of a call: a label over the text, and the button that copies that text. */
function Section({ label, text, copy }: { label: string; text: string; copy: string }) {
  return (
    <div className="section">
      <div className="section-label">{label}</div>
      <div className="plain">{text}</div>
      <CopyButton text={text} label={copy} />
    </div>
  );
}

/** A tool result on its own, or under the call it answered: literal text, folded. */
function ToolResult({ content }: { content: string }) {
  return (
    <details className="tool">
      <FoldHeading label={t('roles.tool')} />
      <div className="plain">{content}</div>
      <CopyButton text={content} label={t('copy.result')} />
    </details>
  );
}

/** Pretty arguments: JSON indented when it parses, exactly as written when it does not. */
function prettyArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2);
  } catch {
    return args;
  }
}

/** What a tool call reaches: `run_on_node` names the node and the capability on it; any other
 *  tool reaches no node. While the arguments are still streaming there is nothing to read yet. */
function callTarget(name: string, args: string): { node: string; cap: string } {
  if (name !== 'run_on_node') return { node: '', cap: '' };
  try {
    const parsed: unknown = JSON.parse(args);
    if (typeof parsed !== 'object' || parsed === null) return { node: '', cap: '' };
    const { node, tool_name: capability } = parsed as { node?: unknown; tool_name?: unknown };
    if (typeof node !== 'string' || node === '') return { node: '', cap: '' };
    return { node, cap: typeof capability === 'string' ? capability : '' };
  } catch {
    // Not JSON yet, or never will be: the call is only its own tool name.
    return { node: '', cap: '' };
  }
}

/** One node as the page's directory read knows it: the drawing its manifest carries, and the words
 *  its manifest gives each capability, per language (`{ en: 'Render', 'zh-CN': '渲染' }`). */
export type NodeRow = {
  readonly icon?: string;
  readonly caps?: Readonly<Record<string, Readonly<Record<string, string>>>>;
};

/** Each node the page may show a call to, by node name, as the directory read last returned it. */
export type NodeDirectory = Readonly<Record<string, NodeRow>>;

/** This node's own name in that directory: the tools the model calls straight on the agent
 *  (`read_cache`, `list_tools`, …) are the agent's own capabilities, so they wear its drawing. */
const SELF_NODE = 'agent';

/** The page's own words for the tools the model calls on this node: anything else is a capability
 *  of some node and reads as that node's word for it (or the bus name when nobody wrote one). */
const TOOL_KEYS: Readonly<Record<string, string>> = {
  run_on_node: 'tool.runNode',
  list_nodes: 'tool.listNodes',
  list_node_tools: 'tool.listTools',
  read_cache: 'tool.readCache',
  search_cache: 'tool.searchCache',
  create_agent: 'tool.createAgent',
  destroy_agent: 'tool.destroyAgent',
  read_all_tools: 'tool.readAllTools',
  whoami: 'tool.whoami',
};

/** The language the page is drawn in now, as the SDK's browser half resolved it. */
function readerLocale(): string {
  const api = (globalThis as { nodeAgentI18n?: { currentLocale?: () => unknown } }).nodeAgentI18n;
  return typeof api?.currentLocale === 'function' ? String(api.currentLocale()) : 'en';
}

/** The word a node wrote for one label in the reader's language: the same fallbacks the SDK reads
 *  (`zh-CN` → `cn` → `zh`, else anything written), undefined when nobody wrote one. */
function localized(
  text: Readonly<Record<string, string>> | undefined,
  locale: string,
): string | undefined {
  if (text === undefined) return undefined;
  const keys = locale === 'zh-CN' ? ['zh-CN', 'cn', 'zh'] : ['en'];
  for (const key of keys) {
    const value = text[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  for (const value of Object.values(text)) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

/** What a question card needs beyond its own tool call: the question the node announced, the asks
 *  the reader has already answered or the node has given up on, and the way to answer. */
export type AskContext = {
  ask: AskQuestion | null;
  sent: Record<string, boolean>;
  timedOut: Record<string, boolean>;
  onAnswer: (id: string, choice: string) => void;
};

/** The question a call asked: the node's announcement while it is waiting, or the call's own
 *  arguments when the card is drawn again from the transcript. null while those arguments are still
 *  being written. */
function questionOf(call: ToolCall, live: AskQuestion | null): AskQuestion | null {
  if (live !== null) return live;
  const raw = call.function?.arguments ?? '';
  if (raw.trim() === '') return null;
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (value === null || typeof value !== 'object') return null;
    return {
      id: call.id ?? '',
      title: typeof value.title === 'string' ? value.title : undefined,
      content: typeof value.content === 'string' ? value.content : undefined,
      selections: Array.isArray(value.selections) ? value.selections.map(String) : undefined,
      input: value.input === 'button' || value.input === 'text' ? value.input : undefined,
      default: typeof value.default === 'string' ? value.default : undefined,
      timeout_seconds:
        typeof value.timeout_seconds === 'number' ? value.timeout_seconds : undefined,
    };
  } catch {
    // Half-written arguments are a question being prepared, not a broken one.
    return null;
  }
}

/** The question the model asked, as a card with the controls it asked for. It is drawn in the
 *  transcript, where the call was made, so a reload or another visit finds it in history with the
 *  answer it got. */
function AskCard({
  call,
  result,
  ctx,
}: {
  call: ToolCall;
  result: string | undefined;
  ctx: AskContext;
}) {
  const id = call.id ?? '';
  const live = ctx.ask !== null && ctx.ask.id === id ? ctx.ask : null;
  const question = questionOf(call, live);
  const [text, setText] = useState('');
  const [now, setNow] = useState(Date.now());
  const outcome = askOutcome(result ?? null);
  const waiting = outcome.state === 'waiting';
  const deadline =
    live !== null && typeof live.deadline === 'string' ? Date.parse(live.deadline) : Number.NaN;
  const left = Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0;
  const timed = waiting && (ctx.timedOut[id] === true || (Number.isFinite(deadline) && left <= 0));

  useEffect(() => {
    if (!waiting || !Number.isFinite(deadline)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [waiting, deadline]);

  if (question === null) {
    return (
      <article className="ask" data-ask-id={id}>
        <div className="ask-badge">{t('ask.preparing')}</div>
        <div className="ask-body plain">{call.function?.arguments ?? ''}</div>
      </article>
    );
  }

  const selections = Array.isArray(question.selections) ? question.selections.map(String) : [];
  const mode =
    question.input === 'button' || question.input === 'text'
      ? question.input
      : selections.length > 0
        ? 'button'
        : 'text';
  const title =
    typeof question.title === 'string' && question.title !== ''
      ? question.title
      : t('ask.defaultTitle');
  const used =
    outcome.state === 'timedOut'
      ? outcome.used
      : typeof question.default === 'string' && question.default !== ''
        ? question.default
        : null;
  const sent = waiting && ctx.sent[id] === true;
  const answerText =
    outcome.state === 'answered' || outcome.state === 'cancelled' || outcome.state === 'failed'
      ? outcome.answer
      : '';
  const badge = !waiting
    ? outcome.state === 'answered'
      ? t('ask.answered')
      : outcome.state === 'cancelled'
        ? t('ask.cancelled')
        : outcome.state === 'timedOut'
          ? t('ask.timedOut')
          : t('ask.failed')
    : sent
      ? t('ask.sent')
      : timed
        ? t('ask.timedOut')
        : live !== null
          ? t('ask.waiting')
          : t('ask.yours');

  return (
    <article className="ask" data-ask-id={id}>
      <div className={'ask-badge' + (outcome.state === 'failed' ? ' error' : '')}>{badge}</div>
      <h4 className="ask-title">{title}</h4>
      {typeof question.content === 'string' && question.content !== '' ? (
        <Markdown source={question.content} className="ask-body" />
      ) : null}
      {!waiting && outcome.state === 'timedOut' ? (
        <div className="ask-countdown">
          {used === null ? t('ask.timedOutNoAnswer') : t('ask.timedOutDefault', { used })}
        </div>
      ) : null}
      {waiting && timed ? (
        <div className="ask-countdown">
          {used === null ? t('ask.timedOutNoAnswer') : t('ask.timedOutDefault', { used })}
        </div>
      ) : null}
      {waiting && !timed && live !== null && Number.isFinite(deadline) ? (
        <div className="ask-countdown">{t('ask.secondsLeft', { seconds: left })}</div>
      ) : null}
      {!waiting && answerText !== '' ? <div className="ask-answer plain">{answerText}</div> : null}
      {!waiting ? null : sent ? (
        <div className="ask-state">{t('ask.sent')}</div>
      ) : timed ? null : mode === 'button' && selections.length > 0 ? (
        <div className="ask-choices">
          {selections.map((choice) => (
            <button
              type="button"
              className="ask-choice"
              key={choice}
              onClick={() => ctx.onAnswer(id, choice)}
            >
              {choice}
            </button>
          ))}
        </div>
      ) : (
        <form
          className="ask-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim() === '') return;
            ctx.onAnswer(id, text);
          }}
        >
          <textarea
            className="ask-text"
            rows={1}
            value={text}
            placeholder={t('ask.placeholder')}
            aria-label={t('ask.placeholder')}
            onChange={(event) => setText(event.target.value)}
          />
          <button type="submit" className="ask-send" disabled={text.trim() === ''}>
            {t('ask.send')}
          </button>
        </form>
      )}
    </article>
  );
}

/** One round of tool calls: the thinking, the prose around it, and a fold per call (an ask_user
 *  call is the question card, not a fold). `waiting` is true while the round is the tail of the
 *  transcript and the agent is still busy: an unanswered call there is being called, not lost. */
function ToolRound({
  message,
  results,
  live,
  waiting,
  ask,
  nodes,
}: {
  message: Message;
  results: Map<string, string>;
  live: boolean;
  waiting: boolean;
  ask: AskContext;
  nodes: NodeDirectory;
}) {
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  return (
    <article className="tool-round">
      <RoleRule />
      {message.reasoning_content ? <Thinking text={message.reasoning_content} live={live} /> : null}
      {message.content ? <Response source={message.content} live={false} /> : null}
      {calls.map((call, index) => {
        const id = call.id ?? '';
        const result = results.get(id);
        if (call.function?.name === 'ask_user') {
          return (
            <AskCard key={'ask-' + (id || String(index))} call={call} result={result} ctx={ask} />
          );
        }
        const args = call.function?.arguments ?? '';
        const name = call.function?.name ?? '';
        const target = callTarget(name, args);
        // A top-level tool is this node's own capability, so it wears the node-agent's drawing; a
        // call addressed to a node wears that node's icon.
        const row = nodes[target.node === '' ? SELF_NODE : target.node];
        // The word the node itself gives the capability in the reader's language; a capability
        // nobody translated keeps the name the bus knows it by. This node's own tools read in the
        // page's words instead, and a tool nobody knows keeps its name.
        const detail =
          target.cap !== ''
            ? (localized(row?.caps?.[target.cap], readerLocale()) ?? target.cap)
            : TOOL_KEYS[name] === undefined
              ? name
              : t(TOOL_KEYS[name]);
        const running = result === undefined && (live || waiting);
        return (
          <details className="call" key={(call.id ?? 'call') + '-' + String(index)}>
            <FoldHeading label={t('tool.call')} detail={detail || '…'} icon={row?.icon} />
            <Section
              label={t('call.arguments')}
              text={prettyArgs(args)}
              copy={t('copy.arguments')}
            />
            {result === undefined ? null : (
              <Section label={t('call.result')} text={result} copy={t('copy.result')} />
            )}
            {result === undefined && !running ? (
              <div className="plain">{t('call.noResult')}</div>
            ) : null}
          </details>
        );
      })}
      <Foot message={message} text={message.content ?? ''} label={t('copy.thisMessage')} />
    </article>
  );
}

/** One message: a bubble, its role row, and whatever its content folds into. */
export function MessageView({
  message,
  results,
  live = false,
  waiting = false,
  ask,
  nodes = {},
}: {
  message: Message;
  results: Map<string, string>;
  live?: boolean;
  waiting?: boolean;
  ask: AskContext;
  nodes?: NodeDirectory;
}) {
  if (message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) {
    return (
      <ToolRound
        message={message}
        results={results}
        live={live}
        waiting={waiting}
        ask={ask}
        nodes={nodes}
      />
    );
  }
  if (message.role === 'tool') return <ToolResult content={message.content ?? ''} />;
  if (message.role === 'system') {
    return (
      <article className="msg system">
        <RoleLine label={t('roles.system')} />
        <SystemText source={message.content ?? ''} live={live} />
      </article>
    );
  }
  // A pushed message is unwrapped first: the envelope names who sent it, the body is the message —
  // and what is copied is the body, the same text the reader sees.
  const pushed = message.role === 'user' ? splitPushMeta(message.content ?? '') : null;
  const body = pushed === null ? (message.content ?? '') : pushed.body;
  return (
    <article className={'msg ' + message.role}>
      {message.role === 'user' ? <RoleLine label={t('roles.user')} from={pushed} /> : null}
      {message.role === 'assistant' && message.reasoning_content ? (
        <Thinking text={message.reasoning_content} live={live} />
      ) : null}
      {message.role === 'assistant' ? (
        <Response source={body} live={live} />
      ) : (
        <div className="plain">{body}</div>
      )}
      {typeof message.log === 'string' && message.log !== '' ? (
        <div className="msg-log">{message.log}</div>
      ) : null}
      <Foot message={message} text={body} label={t('copy.thisMessage')} />
    </article>
  );
}

/** A stable React key per message object: a window that grows above the reader (older lines) must
 *  not renumber the messages already on screen, or their open folds and copied marks move. */
const KEYS = new WeakMap<Message, number>();
let nextKey = 1;
function keyOf(message: Message): string {
  let key = KEYS.get(message);
  if (key === undefined) {
    key = nextKey;
    nextKey += 1;
    KEYS.set(message, key);
  }
  return 'message-' + String(key);
}

/** Every line of the transcript, with each tool result handed to the call that asked for it. */
export function Transcript({
  messages,
  busy = false,
  ask,
  nodes = {},
}: {
  messages: Message[];
  busy?: boolean;
  ask: AskContext;
  nodes?: NodeDirectory;
}) {
  const results = useMemo(() => {
    const byCall = new Map<string, string>();
    for (const message of messages) {
      if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
        byCall.set(message.tool_call_id, message.content ?? '');
      }
    }
    return byCall;
  }, [messages]);
  return (
    <>
      {messages.map((message, index) => {
        if (message.role === 'tool') {
          const owner = messages
            .slice(0, index)
            .reverse()
            .find(
              (before) =>
                before.role === 'assistant' &&
                (before.tool_calls ?? []).some((call) => call.id === message.tool_call_id),
            );
          if (owner !== undefined) return null;
        }
        // A round that is the tail of the transcript is still being called while the agent is busy:
        // its unanswered calls are waiting, not lost.
        let waiting = false;
        if (busy && message.role === 'assistant' && (message.tool_calls?.length ?? 0) > 0) {
          let at = index + 1;
          while (at < messages.length && messages[at]?.role === 'tool') at += 1;
          waiting = at >= messages.length;
        }
        return (
          <MessageView
            key={keyOf(message)}
            message={message}
            results={results}
            waiting={waiting}
            ask={ask}
            nodes={nodes}
          />
        );
      })}
    </>
  );
}
