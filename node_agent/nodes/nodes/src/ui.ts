// The nodes page as DivKit JSON.
//
// The page has four views: a lively home that hands a sentence to the agent, the projects in
// history with Start / Stop / Publish, a small files browser/editor, and this package's guide.
// Every button is a DivKit custom action back to this node (`nodes.ui`), and form values are
// DivKit string variables; `@{name}` in an action payload is replaced by the client with what the
// reader typed.
import type { Text } from '@node-agent/sdk';

type Div = Record<string, unknown>;
type Texts = Readonly<Record<string, Text>>;

export type NodesTab = 'home' | 'nodes' | 'files' | 'doc';
export type NodesNotice = { kind: 'ok' | 'bad'; text: string } | null;
export type ProjectView = { name: string; status: string; entry: string | null };
export type FileEntryView = { name: string; path: string; type: 'dir' | 'file'; size: number };
export type FilePreviewView = {
  path: string;
  mime: string;
  size: number;
  revision: number;
  text: string;
  editable: boolean;
  message?: string;
  image?: string;
};

export type NodesPanelInput = {
  tab: NodesTab;
  language: string;
  texts: Texts;
  notice: NodesNotice;
  want: string;
  projects: ProjectView[];
  dir: string;
  entries: FileEntryView[];
  file: FilePreviewView | null;
  conflict: boolean;
  doc: string;
};

const INK = '#0f172a';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SOFT = '#f8fafc';
const BRAND = '#4f46e5';
const BRAND_DARK = '#3730a3';
const MINT = '#047857';
const ROSE = '#be185d';
const AMBER = '#b45309';
const DANGER = '#b91c1c';

const solid = (color: string): Div[] => [{ type: 'solid', color }];
/** DivKit treats `@{...}` and `\` in a string as an expression. The page shows text, not
 *  expressions, so literal backslashes and literal `@{` are escaped first; an agent's guide or a
 *  saved file may contain either. */
const plain = (value: string): string => value.replace(/\\/g, '\\\\').replace(/@\{/g, '\\@{');
const edge = (top: number, right: number, bottom: number, left: number): Div => ({
  top,
  right,
  bottom,
  left,
});
const text = (value: string, extra: Div = {}): Div => ({
  type: 'text',
  text: plain(value),
  font_size: 14,
  line_height: 20,
  text_color: INK,
  ...extra,
});
const stack = (items: Div[], extra: Div = {}): Div => ({
  type: 'container',
  orientation: 'vertical',
  items,
  item_spacing: 10,
  ...extra,
});
const row = (items: Div[], extra: Div = {}): Div => ({
  type: 'container',
  orientation: 'horizontal',
  items,
  item_spacing: 8,
  ...extra,
});
const action = (cap: string, args?: Div): Div => ({
  url: 'node-agent://custom',
  payload: { cap, ...(args ? { args } : {}) },
});
const escapeArg = (value: unknown): unknown => {
  if (typeof value === 'string') return value.includes('@{') ? value : plain(value);
  if (Array.isArray(value)) return value.map(escapeArg);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, one]) => [key, escapeArg(one)]),
    );
  }
  return value;
};
const pageAction = (args: Div): Div => action('ui', escapeArg(args) as Div);

type ButtonKind = 'primary' | 'secondary' | 'danger' | 'soft';

const button = (
  label: string,
  args: Div,
  kind: ButtonKind = 'primary',
  opts: { compact?: boolean; full?: boolean } = {},
): Div => {
  const palette = {
    primary: { bg: BRAND, fg: '#ffffff', line: BRAND },
    secondary: { bg: '#ffffff', fg: INK, line: '#cbd5e1' },
    danger: { bg: '#ffffff', fg: DANGER, line: '#fecaca' },
    soft: { bg: '#eef2ff', fg: BRAND_DARK, line: '#c7d2fe' },
  }[kind];
  const compact = opts.compact === true;
  return text(label, {
    font_size: compact ? 12 : 14,
    line_height: compact ? 16 : 20,
    font_weight: 'medium',
    text_color: palette.fg,
    text_alignment_horizontal: 'center',
    width: opts.full ? { type: 'match_parent' } : { type: 'wrap_content' },
    paddings: compact ? edge(7, 11, 7, 11) : edge(12, 16, 12, 16),
    background: solid(palette.bg),
    border: { stroke: { width: 1, color: palette.line }, corner_radius: compact ? 9 : 12 },
    actions: [pageAction(args)],
  });
};

const inputDiv = (variable: string, hint: string, extra: Div = {}): Div => ({
  type: 'input',
  text_variable: variable,
  hint_text: plain(hint),
  keyboard_type: 'single_line_text',
  text_color: INK,
  hint_color: '#94a3b8',
  font_size: 15,
  line_height: 21,
  paddings: edge(12, 14, 12, 14),
  background: solid('#ffffff'),
  border: { stroke: { width: 1, color: '#cbd5e1' }, corner_radius: 12 },
  accessibility: { description: plain(hint) },
  ...extra,
});

const noticeBlock = (notice: NodesNotice): Div[] => {
  if (!notice) return [];
  const ok = notice.kind === 'ok';
  return [
    text(notice.text, {
      font_size: 13,
      line_height: 19,
      text_color: ok ? '#166534' : DANGER,
      background: solid(ok ? '#f0fdf4' : '#fef2f2'),
      border: {
        stroke: { width: 1, color: ok ? '#bbf7d0' : '#fecaca' },
        corner_radius: 10,
      },
      paddings: edge(10, 12, 10, 12),
    }),
  ];
};

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let at = 0;
  while (value >= 1024 && at < units.length - 1) {
    value /= 1024;
    at += 1;
  }
  return `${value.toFixed(at === 0 ? 0 : 1)} ${units[at] ?? 'B'}`;
}

function tabBar(active: NodesTab, t: (key: string) => string): Div {
  const tabs: [NodesTab, string][] = [
    ['home', t('nav.home')],
    ['nodes', t('nav.nodes')],
    ['files', t('nav.files')],
    ['doc', t('nav.doc')],
  ];
  return row(
    tabs.map(([name, label]) =>
      button(label, { tab: name }, name === active ? 'primary' : 'secondary', { compact: true }),
    ),
    { layout_mode: 'wrap', line_spacing: 8, item_spacing: 8 },
  );
}

function header(active: NodesTab, t: (key: string) => string): Div {
  return stack(
    [
      row(
        [
          text('✨', { font_size: 24, line_height: 28 }),
          stack(
            [
              text(t('nav.brand'), {
                font_size: 18,
                line_height: 22,
                font_weight: 'bold',
                text_color: INK,
              }),
              text(t('nav.tagline'), { font_size: 11, line_height: 15, text_color: MUTED }),
            ],
            { item_spacing: 1 },
          ),
        ],
        { item_spacing: 9, content_alignment_vertical: 'center' },
      ),
      tabBar(active, t),
    ],
    {
      item_spacing: 10,
      background: solid('#ffffff'),
      border: { stroke: { width: 1, color: LINE }, corner_radius: 16 },
      paddings: edge(12, 14, 12, 14),
    },
  );
}

function badge(label: string, fg: string, bg: string, line: string): Div {
  return text(label, {
    font_size: 11,
    line_height: 15,
    font_weight: 'medium',
    text_color: fg,
    width: { type: 'wrap_content' },
    paddings: edge(4, 9, 4, 9),
    background: solid(bg),
    border: { stroke: { width: 1, color: line }, corner_radius: 999 },
  });
}

function homePage(
  input: NodesPanelInput,
  t: (key: string, params?: Record<string, string | number>) => string,
): Div {
  const suggestions = [t('home.suggest1'), t('home.suggest2'), t('home.suggest3')];
  const suggestionChips = row(
    suggestions.map((idea) =>
      button(idea, { action: 'prefill', want: idea }, 'secondary', { compact: true }),
    ),
    {
      layout_mode: 'wrap',
      line_spacing: 8,
      item_spacing: 8,
      content_alignment_horizontal: 'center',
    },
  );

  const step = (emoji: string, title: string, body: string, bg: string, fg: string): Div =>
    stack(
      [
        text(emoji, { font_size: 22, line_height: 26 }),
        text(title, { font_size: 13, line_height: 18, font_weight: 'bold', text_color: fg }),
        text(body, { font_size: 11, line_height: 16, text_color: MUTED }),
      ],
      {
        item_spacing: 4,
        background: solid(bg),
        border: { stroke: { width: 1, color: '#ffffff' }, corner_radius: 14 },
        paddings: edge(12, 12, 12, 12),
      },
    );

  const steps: Div = {
    type: 'grid',
    column_count: '@{card_width >= 620 ? 3 : 1}',
    items: [
      step('💬', t('home.step1Title'), t('home.step1Body'), '#eef2ff', BRAND_DARK),
      step('🧩', t('home.step2Title'), t('home.step2Body'), '#fdf2f8', ROSE),
      step('🚀', t('home.step3Title'), t('home.step3Body'), '#ecfdf5', MINT),
    ],
  };

  const composer = stack(
    [
      inputDiv('want', t('home.prompt'), {
        font_size: 18,
        line_height: 24,
        font_weight: 'medium',
        paddings: edge(16, 18, 16, 18),
        border: { stroke: { width: 2, color: '#c7d2fe' }, corner_radius: 16 },
      }),
      text(t('home.hint'), {
        font_size: 12,
        line_height: 17,
        text_color: MUTED,
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
      button(t('home.send'), { action: 'create', want: '@{want}' }, 'primary', { full: true }),
      ...noticeBlock(input.notice),
    ],
    {
      item_spacing: 12,
      background: solid('#ffffff'),
      border: { stroke: { width: 1, color: '#e0e7ff' }, corner_radius: 22 },
      paddings: edge(18, 18, 18, 18),
    },
  );

  const hero = stack(
    [
      row(
        [
          text('●', { font_size: 14, text_color: '#6366f1' }),
          text('●', { font_size: 14, text_color: '#ec4899' }),
          text('●', { font_size: 14, text_color: '#f59e0b' }),
          text('●', { font_size: 14, text_color: '#10b981' }),
          text('●', { font_size: 14, text_color: '#0ea5e9' }),
        ],
        { item_spacing: 5, content_alignment_horizontal: 'center' },
      ),
      text(t('home.kicker'), {
        font_size: 11,
        line_height: 15,
        font_weight: 'medium',
        text_color: BRAND_DARK,
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
      text(t('home.title'), {
        font_size: 30,
        line_height: 36,
        font_weight: 'bold',
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
      text(t('home.subtitle'), {
        font_size: 14,
        line_height: 21,
        text_color: MUTED,
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
      composer,
      text(t('home.suggestTitle'), {
        font_size: 12,
        line_height: 17,
        text_color: MUTED,
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
      suggestionChips,
      steps,
    ],
    {
      item_spacing: 16,
      background: solid('#ffffff'),
      border: { stroke: { width: 1, color: '#ffffff' }, corner_radius: 26 },
      paddings: edge(26, 22, 24, 22),
    },
  );

  return stack([header('home', t), hero], {
    item_spacing: 16,
    background: [{ type: 'gradient', angle: 135, colors: ['#eef2ff', '#fdf2f8', '#fff7ed'] }],
    paddings: edge(18, 18, 28, 18),
  });
}

function statusBadge(status: string, t: (key: string) => string): Div {
  const map: Record<string, { key: string; fg: string; bg: string; line: string }> = {
    running: { key: 'projects.statusRunning', fg: '#166534', bg: '#dcfce7', line: '#86efac' },
    stopped: { key: 'projects.statusStopped', fg: '#475569', bg: '#f1f5f9', line: '#cbd5e1' },
    timeout: { key: 'projects.statusTimeout', fg: AMBER, bg: '#fffbeb', line: '#fde68a' },
    killed: { key: 'projects.statusKilled', fg: DANGER, bg: '#fef2f2', line: '#fecaca' },
    exited: { key: 'projects.statusExited', fg: '#1d4ed8', bg: '#eff6ff', line: '#bfdbfe' },
    failed: { key: 'projects.statusFailed', fg: DANGER, bg: '#fef2f2', line: '#fecaca' },
  };
  const one = map[status] ?? {
    key: 'projects.statusUnknown',
    fg: '#475569',
    bg: '#f1f5f9',
    line: '#cbd5e1',
  };
  return badge(t(one.key), one.fg, one.bg, one.line);
}

function projectCard(
  project: ProjectView,
  t: (key: string, params?: Record<string, string | number>) => string,
): Div {
  const running = project.status === 'running';
  const actions: Div[] = [];
  if (project.entry) {
    actions.push(
      running
        ? button(t('projects.stop'), { action: 'stop', name: project.name }, 'danger', {
            compact: true,
          })
        : button(
            t('projects.start'),
            { action: 'start', path: project.entry, name: project.name },
            'primary',
            { compact: true },
          ),
    );
  }
  return stack(
    [
      row(
        [
          row(
            [
              text('🧩', { font_size: 18, line_height: 22 }),
              text(project.name, {
                font_size: 15,
                line_height: 20,
                font_weight: 'bold',
                font_family: 'monospace',
              }),
            ],
            { item_spacing: 6, content_alignment_vertical: 'center' },
          ),
          statusBadge(project.status, t),
        ],
        {
          item_spacing: 8,
          content_alignment_vertical: 'center',
          content_alignment_horizontal: 'space_between',
        },
      ),
      text(project.entry ? `${t('projects.entry')}: ${project.entry}` : t('projects.noEntry'), {
        font_size: 11,
        line_height: 16,
        font_family: 'monospace',
        text_color: MUTED,
        width: { type: 'match_parent' },
      }),
      row(actions, { item_spacing: 8, layout_mode: 'wrap', line_spacing: 6 }),
    ],
    {
      item_spacing: 8,
      background: solid('#ffffff'),
      border: { stroke: { width: 1, color: LINE }, corner_radius: 14 },
      paddings: edge(13, 14, 13, 14),
    },
  );
}

function nodesPage(
  input: NodesPanelInput,
  t: (key: string, params?: Record<string, string | number>) => string,
): Div {
  const empty = stack(
    [
      text('🧩', {
        font_size: 40,
        line_height: 46,
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
      text(t('projects.emptyTitle'), {
        font_size: 16,
        line_height: 22,
        font_weight: 'bold',
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
      text(t('projects.emptyBody'), {
        font_size: 12,
        line_height: 18,
        text_color: MUTED,
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
      row([button(t('projects.emptyAction'), { tab: 'home' }, 'primary', { compact: true })], {
        content_alignment_horizontal: 'center',
      }),
    ],
    {
      item_spacing: 8,
      background: solid('#ffffff'),
      border: { stroke: { width: 1, color: LINE }, corner_radius: 16 },
      paddings: edge(24, 18, 24, 18),
    },
  );

  return stack(
    [
      header('nodes', t),
      row(
        [
          stack(
            [
              text(t('projects.title'), { font_size: 22, line_height: 27, font_weight: 'bold' }),
              text(t('projects.subtitle'), { font_size: 12, line_height: 17, text_color: MUTED }),
            ],
            { item_spacing: 2 },
          ),
          row(
            [
              button(t('projects.refresh'), { tab: 'nodes', action: 'refresh' }, 'secondary', {
                compact: true,
              }),
            ],
            { item_spacing: 0 },
          ),
        ],
        { content_alignment_horizontal: 'space_between', content_alignment_vertical: 'center' },
      ),
      ...noticeBlock(input.notice),
      ...(input.projects.length === 0
        ? [empty]
        : input.projects.map((project) => projectCard(project, t))),
      row([button(t('projects.makeNew'), { tab: 'home' }, 'soft', { compact: true })], {
        content_alignment_horizontal: 'center',
      }),
    ],
    { item_spacing: 12, background: solid(SOFT), paddings: edge(18, 18, 24, 18) },
  );
}

function parentOf(dir: string): string {
  if (dir === '' || dir === '.') return '.';
  const parts = dir.split('/').filter((part) => part !== '');
  if (parts.length <= 1) return '.';
  return parts.slice(0, -1).join('/');
}

function entryRow(input: NodesPanelInput, entry: FileEntryView, t: (key: string) => string): Div {
  const dir = entry.type === 'dir';
  const selected = input.file?.path === entry.path;
  const nameArgs: Div = dir
    ? { tab: 'files', dir: entry.path }
    : { tab: 'files', dir: input.dir, file: entry.path };
  return row(
    [
      text(dir ? '📁' : '📄', { font_size: 16, line_height: 20 }),
      text(dir ? `${entry.name}/` : entry.name, {
        font_size: 14,
        line_height: 20,
        font_weight: dir ? 'medium' : 'normal',
        text_color: dir ? BRAND : INK,
        font_family: 'monospace',
        width: { type: 'match_parent', weight: 1 },
        actions: [pageAction(nameArgs)],
      }),
      ...(dir
        ? [text('›', { font_size: 18, line_height: 20, text_color: MUTED })]
        : [
            text(formatSize(entry.size), {
              font_size: 11,
              line_height: 16,
              text_color: MUTED,
            }),
            button(t('files.open'), nameArgs, 'secondary', { compact: true }),
          ]),
    ],
    {
      item_spacing: 7,
      content_alignment_vertical: 'center',
      background: solid(selected ? '#eef2ff' : '#f8fafc'),
      border: { stroke: { width: 1, color: selected ? '#c7d2fe' : LINE }, corner_radius: 10 },
      paddings: edge(7, 9, 7, 9),
    },
  );
}

function filesPage(
  input: NodesPanelInput,
  t: (key: string, params?: Record<string, string | number>) => string,
): Div {
  const parts: Div[] = [
    header('files', t),
    row(
      [
        stack(
          [
            text(t('files.title'), { font_size: 22, line_height: 27, font_weight: 'bold' }),
            text(t('files.subtitle'), { font_size: 12, line_height: 17, text_color: MUTED }),
          ],
          { item_spacing: 2 },
        ),
        row(
          [
            button(
              t('files.refresh'),
              { tab: 'files', dir: input.dir, action: 'refresh' },
              'secondary',
              {
                compact: true,
              },
            ),
          ],
          { item_spacing: 0 },
        ),
      ],
      { content_alignment_horizontal: 'space_between', content_alignment_vertical: 'center' },
    ),
    ...noticeBlock(input.notice),
  ];

  const crumbs: Div[] = [
    text(`📁 ${input.dir === '.' ? t('files.root') : input.dir}`, {
      font_size: 13,
      line_height: 18,
      font_family: 'monospace',
      text_color: INK,
      width: { type: 'match_parent', weight: 1 },
    }),
  ];
  if (input.dir !== '.') {
    crumbs.push(
      button(t('files.up'), { tab: 'files', dir: parentOf(input.dir) }, 'secondary', {
        compact: true,
      }),
    );
  }
  parts.push(
    stack(
      [
        row(crumbs, { item_spacing: 8, content_alignment_vertical: 'center' }),
        ...(input.entries.length === 0
          ? [
              text(t('files.empty'), {
                font_size: 13,
                line_height: 18,
                text_color: MUTED,
                width: { type: 'match_parent' },
                text_alignment_horizontal: 'center',
                paddings: edge(12, 0, 12, 0),
              }),
            ]
          : input.entries.map((entry) => entryRow(input, entry, t))),
      ],
      {
        item_spacing: 8,
        background: solid('#ffffff'),
        border: { stroke: { width: 1, color: LINE }, corner_radius: 14 },
        paddings: edge(12, 12, 12, 12),
      },
    ),
  );

  if (input.file) {
    const file = input.file;
    const meta = [file.mime, formatSize(file.size), `rev ${file.revision}`]
      .filter(Boolean)
      .join(' · ');
    const editor: Div[] = [
      row(
        [
          text(`📄 ${file.path}`, {
            font_size: 13,
            line_height: 18,
            font_weight: 'bold',
            font_family: 'monospace',
            width: { type: 'match_parent', weight: 1 },
          }),
          button(t('files.back'), { tab: 'files', dir: input.dir }, 'secondary', { compact: true }),
        ],
        { item_spacing: 8, content_alignment_vertical: 'center' },
      ),
      text(meta, { font_size: 11, line_height: 16, text_color: MUTED }),
    ];
    if (file.editable) {
      editor.push({
        type: 'input',
        text_variable: 'content',
        hint_text: '',
        keyboard_type: 'multi_line_text',
        text_color: INK,
        hint_color: '#94a3b8',
        font_size: 12,
        line_height: 18,
        height: { type: 'fixed', value: 340 },
        paddings: edge(10, 12, 10, 12),
        background: solid('#0f172a'),
        border: { stroke: { width: 1, color: '#334155' }, corner_radius: 10 },
        accessibility: { description: plain(file.path) },
      });
      editor.push(
        row(
          [
            button(
              t('files.save'),
              {
                tab: 'files',
                dir: input.dir,
                file: file.path,
                action: 'save-file',
                content: '@{content}',
                expectedRevision: file.revision,
              },
              'primary',
              { compact: true },
            ),
            button(
              t('files.reload'),
              { tab: 'files', dir: input.dir, file: file.path, action: 'reload-file' },
              'secondary',
              { compact: true },
            ),
            ...(input.conflict
              ? [
                  button(
                    t('files.overwrite'),
                    {
                      tab: 'files',
                      dir: input.dir,
                      file: file.path,
                      action: 'force-save',
                      content: '@{content}',
                    },
                    'danger',
                    { compact: true },
                  ),
                ]
              : []),
          ],
          { item_spacing: 8, layout_mode: 'wrap', line_spacing: 6 },
        ),
      );
    } else {
      editor.push(
        text(file.message ?? t('files.notPreviewable'), {
          font_size: 13,
          line_height: 19,
          text_color: AMBER,
          background: solid('#fffbeb'),
          border: { stroke: { width: 1, color: '#fde68a' }, corner_radius: 10 },
          paddings: edge(10, 12, 10, 12),
        }),
      );
    }
    parts.push(
      stack(editor, {
        item_spacing: 10,
        background: solid('#ffffff'),
        border: { stroke: { width: 1, color: LINE }, corner_radius: 14 },
        paddings: edge(12, 12, 12, 12),
      }),
    );
  } else {
    parts.push(
      text(t('files.pick'), {
        font_size: 12,
        line_height: 17,
        text_color: MUTED,
        width: { type: 'match_parent' },
        text_alignment_horizontal: 'center',
      }),
    );
  }

  return stack(parts, {
    item_spacing: 12,
    background: solid(SOFT),
    paddings: edge(18, 18, 24, 18),
  });
}

function markdownBlocks(source: string): Div[] {
  const blocks: Div[] = [];
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  let paragraph: string[] = [];
  let code: string[] = [];
  let inCode = false;

  const inline = (value: string): string =>
    value
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1');

  const flushParagraph = (): void => {
    const joined = paragraph.join(' ').trim();
    paragraph = [];
    if (joined === '') return;
    blocks.push(
      text(inline(joined), {
        font_size: 13,
        line_height: 20,
        text_color: INK,
        width: { type: 'match_parent' },
        paddings: edge(0, 0, 0, 0),
      }),
    );
  };

  const flushCode = (): void => {
    const body = code.join('\n').replace(/\n+$/, '');
    code = [];
    if (body === '') return;
    blocks.push(
      text(body, {
        font_size: 11,
        line_height: 17,
        font_family: 'monospace',
        text_color: '#e2e8f0',
        background: solid('#0f172a'),
        border: { stroke: { width: 1, color: '#334155' }, corner_radius: 10 },
        paddings: edge(11, 12, 11, 12),
        width: { type: 'match_parent' },
      }),
    );
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (line.trim().startsWith('```')) {
      if (inCode) {
        inCode = false;
        flushCode();
      } else {
        flushParagraph();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      code.push(raw);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      const depth = heading[1]?.length ?? 1;
      const title = inline(heading[2] ?? '').trim();
      const size = depth === 1 ? 24 : depth === 2 ? 19 : depth === 3 ? 16 : 14;
      blocks.push(
        text(title, {
          font_size: size,
          line_height: size + 6,
          font_weight: 'bold',
          text_color: INK,
          width: { type: 'match_parent' },
          margins: { top: depth <= 2 ? 8 : 4, right: 0, bottom: 0, left: 0 },
        }),
      );
      continue;
    }
    if (line.trim() === '') {
      flushParagraph();
      continue;
    }
    if (/^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes('-')) continue;
    if (line.trim().startsWith('|')) {
      flushParagraph();
      const cells = line
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((cell) => inline(cell.trim()));
      blocks.push(
        text(cells.join('  ·  '), {
          font_size: 11,
          line_height: 17,
          text_color: MUTED,
          width: { type: 'match_parent' },
          font_family: 'monospace',
        }),
      );
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushParagraph();
      const marker = /^\d/.test(item[2] ?? '') ? item[2] : '•';
      const indent = Math.min((item[1] ?? '').length, 8) * 3;
      blocks.push(
        text(`${marker} ${inline(item[3] ?? '')}`, {
          font_size: 13,
          line_height: 19,
          text_color: INK,
          width: { type: 'match_parent' },
          paddings: edge(0, 0, 0, indent + 8),
        }),
      );
      continue;
    }
    if (line.startsWith('> ')) {
      flushParagraph();
      blocks.push(
        text(inline(line.slice(2)), {
          font_size: 12,
          line_height: 18,
          text_color: MUTED,
          width: { type: 'match_parent' },
          paddings: edge(0, 0, 0, 10),
        }),
      );
      continue;
    }
    paragraph.push(line.trim());
  }
  if (inCode) flushCode();
  flushParagraph();
  if (blocks.length === 0) {
    blocks.push(text('', { font_size: 13, line_height: 18, text_color: MUTED }));
  }
  return blocks;
}

function docPage(
  input: NodesPanelInput,
  t: (key: string, params?: Record<string, string | number>) => string,
): Div {
  return stack(
    [
      header('doc', t),
      row(
        [
          stack(
            [
              text(t('doc.title'), { font_size: 22, line_height: 27, font_weight: 'bold' }),
              text(t('doc.subtitle'), { font_size: 12, line_height: 17, text_color: MUTED }),
            ],
            { item_spacing: 2 },
          ),
          button(t('doc.refresh'), { tab: 'doc', action: 'refresh' }, 'secondary', {
            compact: true,
          }),
        ],
        { content_alignment_horizontal: 'space_between', content_alignment_vertical: 'center' },
      ),
      ...noticeBlock(input.notice),
      stack(markdownBlocks(input.doc), {
        item_spacing: 10,
        background: solid('#ffffff'),
        border: { stroke: { width: 1, color: LINE }, corner_radius: 14 },
        paddings: edge(16, 18, 18, 18),
      }),
    ],
    { item_spacing: 12, background: solid(SOFT), paddings: edge(18, 18, 24, 18) },
  );
}

export function nodesPanel(input: NodesPanelInput): {
  format: 'divkit';
  json: { card: Record<string, unknown>; templates: Record<string, never> };
} {
  const { language, texts } = input;
  const t = (key: string, params?: Record<string, string | number>): string =>
    texts[key]?.get(language, params) ?? key;
  const root =
    input.tab === 'home'
      ? homePage(input, t)
      : input.tab === 'nodes'
        ? nodesPage(input, t)
        : input.tab === 'files'
          ? filesPage(input, t)
          : docPage(input, t);

  const cardRoot: Div = {
    ...root,
    extensions: [{ id: 'size_provider', params: { width_variable_name: 'card_width' } }],
  };

  return {
    format: 'divkit',
    json: {
      card: {
        log_id: 'nodes-ui',
        variables: [
          { type: 'integer', name: 'card_width', value: 0 },
          { type: 'string', name: 'want', value: plain(input.want) },
          { type: 'string', name: 'content', value: plain(input.file?.text ?? '') },
        ],
        states: [{ state_id: 0, div: cardRoot }],
      },
      templates: {},
    },
  };
}
