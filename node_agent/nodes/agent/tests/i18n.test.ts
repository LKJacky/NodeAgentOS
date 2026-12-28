// The page's words, and the manifest's: every sentence the page shows has one in both languages, the
// two files hold exactly the same keys, and the directory names the node, every capability and every
// argument of it in the reader's language. A key renamed in the markup and not in the files reads as a
// key on the screen; a sentence only one language has is a hole a translator cannot see.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  labelText,
  loadResource,
  nodeManifestOfPackage,
  paintPage,
  type Resource,
} from '@node-agent/sdk';

const ROOT = new URL('..', import.meta.url);
const HTML = readFileSync(new URL('src/ui.html', ROOT), 'utf8');

/** A resource file as dotted keys: `{ settings: { save: 'Save' } }` → `settings.save`. */
function flatten(entries: unknown, prefix = '', into: Record<string, string> = {}) {
  for (const [name, value] of Object.entries((entries ?? {}) as Record<string, unknown>)) {
    const key = prefix === '' ? name : `${prefix}.${name}`;
    if (typeof value === 'string') into[key] = value;
    else if (value !== null && typeof value === 'object') flatten(value, key, into);
  }
  return into;
}

/** One language's file, flat: what a translator edits, as the page and the manifest read it. */
function resource(locale: 'en' | 'zh-CN'): Record<string, string> {
  return flatten(JSON.parse(readFileSync(new URL(`src/i18n/${locale}.json`, ROOT), 'utf8')));
}

/** The page as the node serves it, in one language. */
function drawn(language?: string): string {
  const words: Resource = loadResource(new URL('src/i18n/', ROOT));
  return paintPage(HTML, words, language === undefined ? {} : { language });
}

test('every word the page shows has a sentence in both languages', () => {
  const en = resource('en');
  const zh = resource('zh-CN');
  const marked = [...HTML.matchAll(/data-text-(?:placeholder-|label-|title-)?key="([^"]+)"/g)].map(
    (one) => String(one[1]),
  );
  // The sentences the page shows: the shell's markers, and every t() the React app calls (the form'
  // fields and the state words are built from a name, so their keys are listed here too).
  const app = ['src/ui/App.tsx', 'src/ui/Settings.tsx', 'src/ui/Transcript.tsx']
    .map((file) => readFileSync(new URL(file, ROOT), 'utf8'))
    .join('\n');
  // `t('settings.' + name)` is a prefix, not a key: the keys it builds are listed below.
  const built = [...app.matchAll(/\bt\('([^']+)'/g)]
    .map((one) => String(one[1]))
    .filter((key) => !key.endsWith('.'));
  for (const field of [
    'maxAgents',
    'maxInputLengthPerTurn',
    'max_steps',
    'maxCompletionTokens',
    'compressionThreshold',
    'compressionOverflow',
    'compressionTokens',
    'cacheSize',
    'cachePageSize',
    'compressionNotice',
    'continueNotice',
    'allowSpawn',
    'allowAskUser',
    'allowSearchCache',
    'radicalForget',
    'addMetaInfo',
    'allow_node',
  ]) {
    built.push(`settings.${field}`, `settings.${field}Hint`);
  }
  for (const section of ['limits', 'compression', 'cache', 'notices', 'tools']) {
    built.push(`settings.section.${section}`);
  }
  for (const state of ['idle', 'generating', 'tool', 'stopping']) built.push(`state.${state}`);
  assert.ok(marked.length > 0, 'the shell marks the words it draws before the app runs');
  assert.ok(marked.includes('title'), 'the page title is one of them');
  assert.ok(built.length >= 20, 'the sentences it builds at run time go through t(…)');

  for (const key of [...marked, ...built]) {
    assert.equal(typeof en[key], 'string', `${key} has English`);
    assert.equal(typeof zh[key], 'string', `${key} has Chinese`);
    assert.notEqual(en[key]?.trim(), '', `${key} is not blank in English`);
    assert.notEqual(zh[key]?.trim(), '', `${key} is not blank in Chinese`);
  }

  // One file per language, the same keys in each: a translator sees exactly what is missing.
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());

  // A sentence with a placeholder keeps it in both languages, or the value it carries is lost.
  for (const [key, value] of Object.entries(en)) {
    const holes = [...value.matchAll(/\{(\w+)\}/g)].map((one) => String(one[1])).sort();
    if (holes.length === 0) continue;
    const translated = [...(zh[key] ?? '').matchAll(/\{(\w+)\}/g)].map((one) => String(one[1]));
    assert.deepEqual(translated.sort(), holes, `${key} carries the same placeholders in both`);
  }
});

test('the settings panel has a sentence for every field, in both languages', () => {
  const en = resource('en');
  const zh = resource('zh-CN');
  // The fields the node's `settings` capability takes, each with the words a reader needs: the label
  // and the range under it. A field the panel cannot name is a field nobody can change.
  const fields = [
    'maxAgents',
    'maxInputLengthPerTurn',
    'max_steps',
    'maxCompletionTokens',
    'compressionThreshold',
    'compressionOverflow',
    'compressionTokens',
    'cacheSize',
    'cachePageSize',
    'compressionNotice',
    'continueNotice',
    'allowSpawn',
    'allowAskUser',
    'allowSearchCache',
    'radicalForget',
    'addMetaInfo',
    'allow_node',
  ];
  // The fields this release removed, and the words a page showed for them: a sentence left behind in
  // one language is a field nobody can change any more, spelled out on the screen.
  const removed = [
    'systemPrompt',
    'systemPromptPlaceholder',
    'systemPromptHint',
    'streamIdleMs',
    'streamIdleMsHint',
    'askTimeoutSeconds',
    'askTimeoutSecondsHint',
    'restoreAgents',
    'restoreAgentsHint',
    'retentionMaxMessages',
    'retentionMaxMessagesHint',
    'retentionTtlMs',
    'retentionTtlMsHint',
  ];
  for (const gone of removed) {
    for (const [locale, filled] of [
      ['en', en],
      ['zh-CN', zh],
    ] as const) {
      assert.equal(
        Object.hasOwn(filled, `settings.${gone}`),
        false,
        `settings.${gone} is gone from ${locale}`,
      );
    }
    assert.equal(
      HTML.includes(`settings.${gone}`),
      false,
      `the page no longer marks settings.${gone}`,
    );
  }
  const others = ['open', 'title', 'hint', 'provider', 'save', 'saving', 'reset', 'close'];
  for (const field of [...fields, ...others]) {
    for (const [locale, filled] of [
      ['en', en],
      ['zh-CN', zh],
    ] as const) {
      assert.equal(
        typeof filled[`settings.${field}`],
        'string',
        `settings.${field} is named in ${locale}`,
      );
    }
  }
  for (const field of fields) {
    assert.equal(typeof en[`settings.${field}Hint`], 'string', `${field} states its range`);
    assert.equal(
      typeof zh[`settings.${field}Hint`],
      'string',
      `${field} states its range in Chinese`,
    );
  }
  // The page's own keys for the two answers a save can produce.
  for (const key of ['saved', 'unchanged', 'resetDone', 'saveFailed', 'readFailed']) {
    assert.equal(typeof en[`settings.${key}`], 'string', `settings.${key} exists`);
    assert.equal(typeof zh[`settings.${key}`], 'string', `settings.${key} exists in Chinese`);
  }
});

test('the manifest names the node, every capability and every argument, in both languages', () => {
  const manifest = nodeManifestOfPackage(fileURLToPath(ROOT));
  const labels = manifest.labels;
  assert.ok(labels, 'the package declares its words, so the manifest carries labels');

  for (const locale of ['en', 'zh-CN'] as const) {
    assert.ok(labelText(labels.node, locale), `the node is named in ${locale}`);
    for (const cap of Object.keys(manifest.caps)) {
      assert.ok(labelText(labels.caps?.[cap], locale), `${cap} is named in ${locale}`);
      const schema = manifest.caps[cap] as { properties?: Record<string, unknown> };
      for (const arg of Object.keys(schema.properties ?? {}))
        assert.ok(
          labelText(labels.args?.[cap]?.[arg], locale),
          `${cap}.${arg} is named in ${locale}`,
        );
    }
  }

  // The settings capability is named the way a reader looking for it would look.
  assert.equal(labelText(labels.caps?.settings, 'en'), 'Settings');
  assert.equal(labelText(labels.caps?.settings, 'zh-CN'), '设置');
  assert.equal(labelText(labels.args?.settings?.maxAgents, 'en'), 'Sub-agents at once');
  assert.equal(labelText(labels.args?.settings?.maxAgents, 'zh-CN'), '同时运行的子智能体');
});
test('the settings panel is drawn in the language asked for', () => {
  // The panel is React now: its sentences are read from the resource at run time, so what is drawn
  // before the bundle runs is the page's language and the resource it will read. What is checked
  // here is that both travel, and that the panel reads the words it shows.
  const english = drawn('en');
  const chinese = drawn('zh-CN');
  assert.match(english, /<html lang="en"/);
  assert.match(chinese, /<html lang="zh-CN"/, 'the language asked for is the language drawn');

  for (const [page, language] of [
    [english, 'en'],
    [chinese, 'zh-CN'],
  ] as const) {
    const embedded = /<script type="application\/json" data-i18n-resource>(.*?)<\/script>/.exec(
      page,
    );
    assert.ok(embedded !== null, 'the page carries its resource');
    const carried = JSON.parse(embedded[1] ?? '') as Record<string, Record<string, string>>;
    const words = carried[language] ?? {};
    for (const key of [
      'settings.title',
      'settings.hint',
      'settings.maxAgents',
      'settings.compressionThreshold',
      'settings.cacheSize',
      'settings.allowSpawn',
      'settings.allowAskUser',
      'settings.save',
      'settings.close',
      'settings.open',
    ]) {
      assert.equal(typeof words[key], 'string', `${key} is carried in ${language}`);
      assert.notEqual(words[key]?.trim(), '', `${key} is not blank in ${language}`);
    }
  }

  const settingsSource = readFileSync(new URL('src/ui/Settings.tsx', ROOT), 'utf8');
  for (const key of ['settings.title', 'settings.save', 'settings.reset', 'settings.close']) {
    assert.ok(settingsSource.includes(key), `the panel reads ${key}`);
  }
  assert.equal(
    settingsSource.includes('settings.systemPrompt'),
    false,
    'the instruction line is gone',
  );
  const appSource = readFileSync(new URL('src/ui/App.tsx', ROOT), 'utf8');
  assert.ok(appSource.includes("'settings.open'"), 'the gear button is named in the reader words');
});
