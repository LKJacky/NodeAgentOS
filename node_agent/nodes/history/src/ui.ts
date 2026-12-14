// The storage page as DivKit JSON. The node already knows the usage, so the page is drawn complete
// and the shell only has to render it; Refresh re-asks this node, and Reset is a DivKit action.
import type { Text } from '@node-agent/sdk';
import type { HistoryUsage, HistoryUsageNode } from './store.js';

type Div = Record<string, unknown>;
type Texts = Readonly<Record<string, Text>>;

export type HistoryNotice = { kind: 'ok' | 'bad'; text: string } | null;

const INK = '#0f172a';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SOFT = '#f8fafc';
const BRAND = '#4f46e5';
const DANGER = '#b91c1c';

const solid = (color: string): Div[] => [{ type: 'solid', color }];
const edge = (top: number, right: number, bottom: number, left: number): Div => ({
  top,
  right,
  bottom,
  left,
});
const text = (value: string, extra: Div = {}): Div => ({
  type: 'text',
  text: value,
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

const button = (
  label: string,
  cap: string,
  args: Div | undefined,
  kind: 'primary' | 'secondary' | 'danger',
  compact = false,
): Div => {
  const colors = {
    primary: { bg: BRAND, fg: '#ffffff', line: BRAND },
    secondary: { bg: '#ffffff', fg: INK, line: '#cbd5e1' },
    danger: { bg: '#ffffff', fg: DANGER, line: '#fecaca' },
  }[kind];
  return text(label, {
    font_size: compact ? 12 : 13,
    line_height: compact ? 16 : 18,
    font_weight: 'medium',
    text_color: colors.fg,
    text_alignment_horizontal: 'center',
    width: { type: 'wrap_content' },
    paddings: compact ? edge(5, 9, 5, 9) : edge(9, 13, 9, 13),
    background: solid(colors.bg),
    border: { stroke: { width: 1, color: colors.line }, corner_radius: 8 },
    actions: [action(cap, args)],
  });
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

function nodeCard(
  node: HistoryUsageNode,
  t: (key: string, params?: Record<string, string | number>) => string,
): Div {
  const live = node.running === true ? 'running' : node.running === false ? 'stopped' : '';
  const statusKey =
    live === 'running'
      ? 'status.running'
      : live === 'stopped'
        ? 'status.stopped'
        : 'status.unknown';
  const statusColor = live === 'running' ? '#15803d' : live === 'stopped' ? '#64748b' : '#b45309';
  const name = String(node.node ?? '');
  const info = stack(
    [
      text(name, {
        font_size: 14,
        line_height: 20,
        font_weight: 'bold',
        font_family: 'monospace',
      }),
      text(`● ${t(statusKey)}`, { font_size: 12, line_height: 17, text_color: statusColor }),
      text(
        `${t('table.units')}: ${Number(node.units) || 0}   ·   ${t('table.size')}: ${formatSize(Number(node.bytes) || 0)}`,
        { font_size: 12, line_height: 17, text_color: MUTED },
      ),
    ],
    { item_spacing: 6 },
  );
  return row(
    [info, button(t('action.reset'), 'ui', { action: 'reset', node: name }, 'danger', true)],
    {
      item_spacing: 10,
      content_alignment_vertical: 'center',
      background: solid('#ffffff'),
      border: { stroke: { width: 1, color: LINE }, corner_radius: 12 },
      paddings: edge(14, 14, 14, 14),
    },
  );
}

export function historyPanel(input: {
  usage: HistoryUsage;
  notice: HistoryNotice;
  language: string;
  texts: Texts;
}): {
  format: 'divkit';
  json: { card: Record<string, unknown>; templates: Record<string, never> };
} {
  const { usage, notice, language, texts } = input;
  const t = (key: string, params?: Record<string, string | number>): string =>
    texts[key]?.get(language, params) ?? key;
  const nodes = Array.isArray(usage.nodes) ? usage.nodes : [];

  const statCard = (label: string, value: string): Div =>
    stack(
      [
        text(label, { font_size: 11, line_height: 15, text_color: MUTED }),
        text(value, { font_size: 23, line_height: 28, font_weight: 'bold' }),
      ],
      {
        item_spacing: 2,
        background: solid('#ffffff'),
        border: { stroke: { width: 1, color: LINE }, corner_radius: 12 },
        paddings: edge(13, 14, 13, 14),
      },
    );

  const root = stack(
    [
      row(
        [
          stack(
            [
              text(t('title'), { font_size: 22, line_height: 28, font_weight: 'bold' }),
              text(t('subtitle'), { font_size: 12, line_height: 17, text_color: MUTED }),
            ],
            { item_spacing: 2 },
          ),
        ],
        { item_spacing: 0 },
      ),
      row([button(t('refresh'), 'ui', undefined, 'secondary')], { item_spacing: 0 }),
      {
        type: 'grid',
        column_count: 2,
        items: [
          statCard(t('cards.size'), formatSize(Number(usage.bytes) || 0)),
          statCard(t('cards.nodes'), String(nodes.length)),
        ],
      },
      ...(notice
        ? [
            text(notice.text, {
              font_size: 13,
              line_height: 18,
              text_color: notice.kind === 'ok' ? '#166534' : '#b91c1c',
              background: solid(notice.kind === 'ok' ? '#f0fdf4' : '#fef2f2'),
              border: {
                stroke: { width: 1, color: notice.kind === 'ok' ? '#bbf7d0' : '#fecaca' },
                corner_radius: 8,
              },
              paddings: edge(9, 11, 9, 11),
            }),
          ]
        : []),
      ...(nodes.length === 0
        ? [text(t('empty'), { font_size: 13, line_height: 18, text_color: MUTED })]
        : nodes.map((node) => nodeCard(node, t))),
    ],
    {
      item_spacing: 12,
      background: solid(SOFT),
      paddings: edge(18, 18, 18, 18),
    },
  );

  return {
    format: 'divkit',
    json: {
      card: {
        log_id: 'history-ui',
        variables: [],
        states: [{ state_id: 0, div: root }],
      },
      templates: {},
    },
  };
}
