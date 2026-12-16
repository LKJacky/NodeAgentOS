// The provider page as DivKit JSON.
//
// The webui shell renders this inside a panel iframe; every button/custom action below is sent
// back to this node through `provider.ui` (or another capability) and the answer is another card.
// Form values are DivKit string variables; `@{name}` in an action payload is replaced by the
// client with the value the reader typed.
import type { Resource, Text, ToolArgs } from '@node-agent/sdk';
import { upstreamChoices } from './providers/ai-upstream.js';

type Div = Record<string, unknown>;
type Texts = Readonly<Record<string, Text>>;

export type ProviderRowView = {
  name: string;
  config: Record<string, unknown>;
  has_api_key: boolean;
};

export type ProviderStateView = {
  providers: ProviderRowView[];
  persistent: boolean;
};

export type ProviderForm = {
  name: string;
  upstream: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  organization: string;
  workspaceId: string;
  timeout: string;
  thinking: string;
  thinkingCustom: string;
  extraBody: string;
  editing: boolean;
  hasKey: boolean;
};

export type ProviderNotice = { kind: 'ok' | 'bad'; text: string } | null;

const INK = '#0f172a';
const MUTED = '#64748b';
const LINE = '#e2e8f0';
const SOFT = '#f8fafc';
const BRAND = '#4f46e5';
const DANGER = '#dc2626';
const THINKING_PRESETS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const CUSTOM_THINKING = 'custom';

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

const field = (label: string, input: Div, note?: string): Div =>
  stack(
    [
      text(label, { font_size: 12, line_height: 16, text_color: MUTED }),
      input,
      ...(note ? [text(note, { font_size: 11, line_height: 16, text_color: MUTED })] : []),
    ],
    { item_spacing: 4 },
  );

const inputField = (variable: string, hint: string, description: string, extra: Div = {}): Div => ({
  type: 'input',
  text_variable: variable,
  hint_text: hint,
  keyboard_type: 'single_line_text',
  text_color: INK,
  hint_color: '#94a3b8',
  font_size: 14,
  paddings: edge(9, 11, 9, 11),
  background: solid('#ffffff'),
  border: { stroke: { width: 1, color: '#cbd5e1' }, corner_radius: 8 },
  accessibility: { description },
  ...extra,
});

const select = (
  variable: string,
  options: { value: string; text: string }[],
  description: string,
): Div => ({
  type: 'select',
  value_variable: variable,
  options,
  hint_text: description,
  text_color: INK,
  hint_color: '#94a3b8',
  font_size: 14,
  paddings: edge(9, 11, 9, 11),
  background: solid('#ffffff'),
  border: { stroke: { width: 1, color: '#cbd5e1' }, corner_radius: 8 },
  accessibility: { description },
});

const button = (
  label: string,
  cap: string,
  args: Div | undefined,
  kind: 'primary' | 'secondary' | 'danger' = 'primary',
): Div => {
  const colors = {
    primary: { bg: BRAND, fg: '#ffffff', line: BRAND },
    secondary: { bg: '#ffffff', fg: INK, line: '#cbd5e1' },
    danger: { bg: '#ffffff', fg: DANGER, line: '#fecaca' },
  }[kind];
  return text(label, {
    font_size: 13,
    line_height: 18,
    font_weight: 'medium',
    text_color: colors.fg,
    text_alignment_horizontal: 'center',
    paddings: edge(10, 14, 10, 14),
    background: solid(colors.bg),
    border: { stroke: { width: 1, color: colors.line }, corner_radius: 9 },
    actions: [action(cap, args)],
  });
};

const str = (value: unknown): string =>
  typeof value === 'string' ? value : value == null ? '' : String(value);

/** The form fields a selected provider fills in. */
export function formFromProvider(provider: ProviderRowView | undefined): ProviderForm {
  const config = provider?.config ?? {};
  const upstream = str(config.upstream ?? config.ai_provider) || 'auto';
  const effort = str(config.thinking_effort);
  const custom = effort !== '' && !THINKING_PRESETS.includes(effort);
  return {
    name: provider?.name ?? '',
    upstream: upstreamChoices.some((choice) => choice.id === upstream) ? upstream : 'auto',
    model: str(config.model_name),
    baseUrl: str(config.base_url),
    apiKey: '',
    organization: str(config.organization),
    workspaceId: str(config.workspace_id),
    timeout: config.timeout == null ? '' : str(config.timeout),
    thinking: custom ? CUSTOM_THINKING : effort,
    thinkingCustom: custom ? effort : '',
    extraBody: config.extra_body ? JSON.stringify(config.extra_body, null, 2) : '',
    editing: provider !== undefined,
    hasKey: provider?.has_api_key === true,
  };
}

/** The form values a DivKit action sent back. */
export function formFromArgs(args: ToolArgs): ProviderForm {
  return {
    name: str(args.name),
    upstream: str(args.upstream) || 'auto',
    model: str(args.model),
    baseUrl: str(args.base_url),
    apiKey: str(args.api_key),
    organization: str(args.organization),
    workspaceId: str(args.workspace_id),
    timeout: str(args.timeout),
    thinking: str(args.thinking_effort),
    thinkingCustom: str(args.thinking_custom),
    extraBody: str(args.extra_body),
    editing: args.editing === true || args.editing === 'true',
    hasKey: args.has_key === true || args.has_key === 'true',
  };
}

export function blankForm(): ProviderForm {
  return {
    name: '',
    upstream: 'auto',
    model: '',
    baseUrl: '',
    apiKey: '',
    organization: '',
    workspaceId: '',
    timeout: '',
    thinking: '',
    thinkingCustom: '',
    extraBody: '',
    editing: false,
    hasKey: false,
  };
}

/** Check the form the way the browser used to check it, then make the shared provider config. */
export function configFromForm(form: ProviderForm):
  | {
      ok: true;
      name: string;
      config: Record<string, unknown>;
    }
  | {
      ok: false;
      error: 'required' | 'baseUrl' | 'extraBodyJson' | 'extraBodyObject' | 'timeout';
    } {
  const name = form.name.trim();
  const model = form.model.trim();
  if (!name || !model) return { ok: false, error: 'required' };
  const baseUrl = form.baseUrl.trim();
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) return { ok: false, error: 'baseUrl' };
  let timeout: number | null = null;
  if (form.timeout.trim() !== '') {
    timeout = Number(form.timeout.trim());
    if (!Number.isFinite(timeout)) return { ok: false, error: 'timeout' };
  }
  let extraBody: unknown = null;
  const extraText = form.extraBody.trim();
  if (extraText !== '') {
    try {
      extraBody = JSON.parse(extraText);
    } catch {
      return { ok: false, error: 'extraBodyJson' };
    }
    if (extraBody !== null && (typeof extraBody !== 'object' || Array.isArray(extraBody)))
      return { ok: false, error: 'extraBodyObject' };
  }
  const thinking =
    form.thinking === CUSTOM_THINKING ? form.thinkingCustom.trim() : form.thinking.trim();
  return {
    ok: true,
    name,
    config: {
      type: 'ai-sdk',
      upstream: form.upstream || 'auto',
      model_name: model,
      base_url: baseUrl || null,
      api_key: form.apiKey || null,
      organization: form.organization.trim() || null,
      workspace_id: form.workspaceId.trim() || null,
      timeout,
      thinking_effort: thinking || null,
      extra_body: extraBody,
    },
  };
}

/** The actions that submit the current form values. */
const formArgs = (form: ProviderForm): Div => ({
  name: '@{name}',
  upstream: '@{upstream}',
  model: '@{model}',
  base_url: '@{base_url}',
  api_key: '@{api_key}',
  organization: '@{organization}',
  workspace_id: '@{workspace_id}',
  timeout: '@{timeout}',
  thinking_effort: '@{thinking}',
  thinking_custom: '@{thinking_custom}',
  extra_body: '@{extra_body}',
  editing: form.editing ? 'true' : 'false',
  has_key: form.hasKey ? 'true' : 'false',
});

export function providerPanel(input: {
  state: ProviderStateView;
  form: ProviderForm;
  selected: string;
  notice: ProviderNotice;
  language: string;
  texts: Texts;
}): {
  format: 'divkit';
  json: { card: Record<string, unknown>; templates: Record<string, never> };
} {
  const { state, form, selected, notice, language, texts } = input;
  const t = (key: string, params?: Record<string, string | number>): string =>
    texts[key]?.get(language, params) ?? key;
  const choices = [
    { value: 'auto', text: t('form.auto') },
    ...upstreamChoices.map((choice) => ({ value: choice.id, text: choice.label })),
  ];
  const thinkingOptions = [
    { value: '', text: t('thinking.default') },
    ...THINKING_PRESETS.map((value) => ({ value, text: t(`thinking.${value}`) })),
    { value: CUSTOM_THINKING, text: t('thinking.custom') },
  ];
  const variables = [
    { type: 'integer', name: 'card_width', value: 0 },
    ...[
      ['name', form.name],
      ['upstream', form.upstream],
      ['model', form.model],
      ['base_url', form.baseUrl],
      ['api_key', form.apiKey],
      ['organization', form.organization],
      ['workspace_id', form.workspaceId],
      ['timeout', form.timeout],
      ['thinking', form.thinking],
      ['thinking_custom', form.thinkingCustom],
      ['extra_body', form.extraBody],
    ].map(([name, value]) => ({ type: 'string', name, value })),
  ];

  const providerChips = state.providers.map((provider) => {
    const active = provider.name === selected;
    return text(provider.name, {
      font_size: 13,
      line_height: 18,
      font_weight: active ? 'bold' : 'medium',
      text_color: active ? '#3730a3' : '#334155',
      text_alignment_horizontal: 'center',
      paddings: edge(9, 10, 9, 10),
      background: solid(active ? '#e0e7ff' : '#ffffff'),
      border: {
        stroke: { width: 1, color: active ? '#818cf8' : '#cbd5e1' },
        corner_radius: 9,
      },
      actions: [action('ui', { action: 'select', provider: provider.name })],
    });
  });

  const keyHint = form.hasKey ? t('form.keyKeep') : t('form.keyNew');
  // The fields themselves always form one column. The responsive grid is around the whole
  // provider list and editor below: side by side on a wide page, stacked on a narrow one.
  const formFields: Div[] = [
    field(t('form.name'), inputField('name', t('form.name'), t('form.name'))),
    field(t('form.model'), inputField('model', t('form.model'), t('form.model'))),
    field(t('form.upstream'), select('upstream', choices, t('form.upstream'))),
    field(
      t('form.baseUrl'),
      inputField('base_url', t('form.baseUrl'), t('form.baseUrl'), {
        keyboard_type: 'uri',
      }),
    ),
    field(
      t('form.apiKey'),
      inputField('api_key', keyHint, t('form.apiKey'), { keyboard_type: 'password' }),
    ),
    field(
      t('form.organization'),
      inputField('organization', t('form.organization'), t('form.organization')),
    ),
    field(
      t('form.workspace'),
      inputField('workspace_id', t('form.workspace'), t('form.workspace')),
    ),
    field(
      t('form.timeout'),
      inputField('timeout', t('form.timeout'), t('form.timeout'), { keyboard_type: 'number' }),
    ),
    field(t('form.thinking'), select('thinking', thinkingOptions, t('form.thinking'))),
    field(
      t('form.thinkingCustom'),
      inputField('thinking_custom', t('form.thinkingCustom'), t('form.thinkingCustom')),
    ),
    field(
      t('form.extraBody'),
      inputField('extra_body', '{ "top_k": -1 }', t('form.extraBody'), {
        keyboard_type: 'multi_line_text',
      }),
      t('hint.extraBody'),
    ),
  ];
  const formCard = stack(
    [
      row(
        [
          text(form.editing ? form.name || t('heading') : t('new'), {
            font_size: 17,
            line_height: 24,
            font_weight: 'bold',
          }),
        ],
        { item_spacing: 0 },
      ),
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
      ...formFields,
      row(
        [
          button(t('form.save'), 'ui', { action: 'save', ...formArgs(form) }),
          button(t('form.test'), 'ui', { action: 'test', ...formArgs(form) }, 'secondary'),
          ...(form.editing && state.providers.length > 1
            ? [button(t('form.delete'), 'ui', { action: 'delete', ...formArgs(form) }, 'danger')]
            : []),
        ],
        { item_spacing: 8 },
      ),
    ],
    {
      item_spacing: 12,
      background: solid('#ffffff'),
      border: { stroke: { width: 1, color: LINE }, corner_radius: 14 },
      paddings: edge(16, 16, 16, 16),
    },
  );

  const sidebar = stack(
    [
      row(
        [
          stack(
            [
              text(t('heading'), { font_size: 22, line_height: 28, font_weight: 'bold' }),
              text(state.persistent ? t('note.persistent') : t('note.volatile'), {
                font_size: 12,
                line_height: 17,
                text_color: MUTED,
              }),
            ],
            { item_spacing: 2 },
          ),
        ],
        { item_spacing: 0 },
      ),
      ...providerChips,
      button(t('new'), 'ui', { action: 'new' }, 'secondary'),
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
      {
        type: 'grid',
        column_count: '@{card_width >= 820 ? 2 : 1}',
        items: [
          {
            ...sidebar,
            width: { type: 'match_parent', weight: 1 },
            margins: { top: 0, right: 7, bottom: 14, left: 7 },
          },
          {
            ...formCard,
            width: { type: 'match_parent', weight: 2 },
            margins: { top: 0, right: 7, bottom: 14, left: 7 },
          },
        ],
      },
    ],
    {
      id: 'provider-panel',
      extensions: [{ id: 'size_provider', params: { width_variable_name: 'card_width' } }],
      item_spacing: 0,
      background: solid(SOFT),
      paddings: edge(18, 18, 18, 18),
    },
  );

  return {
    format: 'divkit',
    json: {
      card: {
        log_id: 'provider-ui',
        variables,
        states: [{ state_id: 0, div: root }],
      },
      templates: {},
    },
  };
}
