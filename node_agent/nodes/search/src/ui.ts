// The search page as DivKit JSON. The only thing this page holds is the API key the reader is about
// to save; it is a password input and it never appears in the card (not even when the key is set).
import type { Text } from '@node-agent/sdk';

type Div = Record<string, unknown>;
type Texts = Readonly<Record<string, Text>>;

export type SearchKeyView = {
  configured: boolean;
  source: 'page' | 'environment' | 'none';
  persistent: boolean;
};

export type SearchNotice = { kind: 'ok' | 'bad'; text: string } | null;

const INK = '#0f172a';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SOFT = '#f8fafc';
const BRAND = '#2563eb';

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
  kind: 'primary' | 'secondary',
): Div => {
  const primary = kind === 'primary';
  return text(label, {
    font_size: 13,
    line_height: 18,
    font_weight: 'medium',
    text_color: primary ? '#ffffff' : INK,
    text_alignment_horizontal: 'center',
    paddings: edge(10, 14, 10, 14),
    background: solid(primary ? BRAND : '#ffffff'),
    border: { stroke: { width: 1, color: primary ? BRAND : '#cbd5e1' }, corner_radius: 9 },
    actions: [action(cap, args)],
  });
};

export function searchPanel(input: {
  state: SearchKeyView;
  notice: SearchNotice;
  language: string;
  texts: Texts;
}): {
  format: 'divkit';
  json: { card: Record<string, unknown>; templates: Record<string, never> };
} {
  const { state, notice, language, texts } = input;
  const t = (key: string, params?: Record<string, string | number>): string =>
    texts[key]?.get(language, params) ?? key;
  const statusKey = !state.configured
    ? 'key.none'
    : state.source === 'page'
      ? 'key.saved'
      : 'key.environment';
  const statusColor = !state.configured
    ? '#b45309'
    : state.source === 'page'
      ? '#166534'
      : '#1d4ed8';
  const statusBackground = !state.configured
    ? '#fffbeb'
    : state.source === 'page'
      ? '#f0fdf4'
      : '#eff6ff';
  const statusBorder = !state.configured
    ? '#fde68a'
    : state.source === 'page'
      ? '#bbf7d0'
      : '#bfdbfe';

  const form = stack(
    [
      text(t('key.placeholder'), { font_size: 13, line_height: 18, font_weight: 'medium' }),
      {
        type: 'input',
        text_variable: 'api_key',
        hint_text: t('key.placeholder'),
        keyboard_type: 'password',
        text_color: INK,
        hint_color: '#94a3b8',
        font_size: 14,
        paddings: edge(9, 11, 9, 11),
        background: solid('#ffffff'),
        border: { stroke: { width: 1, color: '#cbd5e1' }, corner_radius: 8 },
        accessibility: { description: t('key.placeholder') },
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
      row(
        [
          button(t('key.save'), 'ui', { action: 'save', api_key: '@{api_key}' }, 'primary'),
          button(t('key.clear'), 'ui', { action: 'clear' }, 'secondary'),
        ],
        { item_spacing: 8 },
      ),
      text(state.persistent ? t('key.persistent') : t('key.volatile'), {
        font_size: 11,
        line_height: 16,
        text_color: MUTED,
      }),
    ],
    {
      item_spacing: 10,
      background: solid('#ffffff'),
      border: { stroke: { width: 1, color: LINE }, corner_radius: 14 },
      paddings: edge(16, 16, 16, 16),
    },
  );

  const root = stack(
    [
      text(t('title'), { font_size: 22, line_height: 28, font_weight: 'bold' }),
      text(t(statusKey), {
        font_size: 13,
        line_height: 18,
        text_color: statusColor,
        background: solid(statusBackground),
        border: { stroke: { width: 1, color: statusBorder }, corner_radius: 8 },
        paddings: edge(9, 11, 9, 11),
      }),
      form,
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
        log_id: 'search-ui',
        variables: [{ type: 'string', name: 'api_key', value: '' }],
        states: [{ state_id: 0, div: root }],
      },
      templates: {},
    },
  };
}
