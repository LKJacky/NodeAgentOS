// The manifest in both languages: every capability the package declares has a name, and every
// argument of every capability has one too, in English and in Chinese. The DivKit page's words are
// checked the same way: every `t('...')` the node can draw exists in both resource files.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { labelText, loadResource, nodeManifestOfPackage } from '@node-agent/sdk';
import { nodes } from './support.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function flatten(entries: unknown, prefix = '', into: Record<string, string> = {}) {
  for (const [name, value] of Object.entries((entries ?? {}) as Record<string, unknown>)) {
    const key = prefix === '' ? name : `${prefix}.${name}`;
    if (typeof value === 'string') into[key] = value;
    else if (value !== null && typeof value === 'object') flatten(value, key, into);
  }
  return into;
}

function resource(locale: 'en' | 'zh-CN'): Record<string, string> {
  return flatten(
    JSON.parse(readFileSync(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8')),
  );
}

test('the two language files carry the same keys', () => {
  assert.deepEqual(Object.keys(resource('zh-CN')).sort(), Object.keys(resource('en')).sort());
});

test('the manifest names the node, every capability and every argument, in both languages', () => {
  const manifest = nodeManifestOfPackage(root);
  const labels = manifest.labels;
  assert.ok(labels, 'the package declares its words, so the manifest carries labels');

  for (const locale of ['en', 'zh-CN'] as const) {
    assert.equal(labelText(labels.node, locale), locale === 'en' ? 'Nodes' : '节点');
    assert.ok(labelText(labels.desc, locale), `the node has a sentence in ${locale}`);
    for (const cap of Object.keys(PACKAGE.node.caps)) {
      assert.ok(labelText(labels.caps?.[cap], locale), `${cap} is named in ${locale}`);
      const schema = PACKAGE.node.caps[cap] as { properties?: Record<string, unknown> };
      for (const arg of Object.keys(schema.properties ?? {}))
        assert.ok(
          labelText(labels.args?.[cap]?.[arg], locale),
          `${cap}.${arg} is named in ${locale}`,
        );
    }
  }
});

test('every word the DivKit page shows has a sentence in both languages, and the page is painted in one', async (t) => {
  const source = [
    readFileSync(new URL('../src/ui.ts', import.meta.url), 'utf8'),
    readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'),
  ].join('\n');
  const en = resource('en');
  const zh = resource('zh-CN');
  const keys = [...new Set([...source.matchAll(/\bt\('([^']+)'/g)].map((one) => String(one[1])))];
  assert.ok(keys.length >= 30, 'the page names the words it shows');
  for (const key of keys) {
    assert.equal(typeof en[key], 'string', `${key} has English`);
    assert.equal(typeof zh[key], 'string', `${key} has Chinese`);
  }

  // The page defaults to English, and a caller naming Chinese gets the Chinese composer.
  const node = nodes(t);
  const english = JSON.stringify(await node.handle('ui', {}));
  assert.match(english, /"hint_text":"I want"/);
  assert.match(english, /Create with Agent/);
  const chinese = JSON.stringify(await node.handle('ui', { language: 'zh-CN' }));
  assert.match(chinese, /"hint_text":"我 想要"/);
  assert.match(chinese, /让 Agent 创建/);
});

test('the words travel with the package: node.i18n is the folder the build copies', () => {
  const i18n = loadResource(new URL('../dist/i18n/', import.meta.url));
  assert.ok(Object.keys(i18n.en ?? {}).length > 10, 'the built package carries English');
  assert.ok(Object.keys(i18n['zh-CN'] ?? {}).length > 10, 'the built package carries Chinese');
  assert.equal(PACKAGE.node.i18n, 'dist/i18n');
});
