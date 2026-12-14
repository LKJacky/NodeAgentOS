// The manifest in both languages: every capability the package declares has a name, and every
// argument of every capability has one too, in English and in Chinese.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { labelText, loadResource, nodeManifestOfPackage, paintPage } from '@node-agent/sdk';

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

test('every word the page shows has a sentence in both languages, and the page is painted in one', () => {
  const PAGE = readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
  const en = resource('en');
  const zh = resource('zh-CN');
  const marked = [...PAGE.matchAll(/data-text-(?:placeholder-|label-|title-)?key="([^"]+)"/g)].map(
    (one) => String(one[1]),
  );
  assert.ok(marked.length >= 20, 'the page marks the words it shows');
  for (const key of marked) {
    assert.equal(typeof en[key], 'string', `${key} has English`);
    assert.equal(typeof zh[key], 'string', `${key} has Chinese`);
  }

  const painted = loadResource(new URL('../src/i18n/', import.meta.url));
  // The page is written in English, so a caller who names no language gets the page it always was.
  const english = paintPage(PAGE, painted, {});
  assert.match(english, /<html lang="en">/);
  assert.match(english, /data-text-key="page.preview.pick">Pick a file on the left\.</);
  assert.match(english, /data-i18n-resource/, 'the words travel with the page');

  const chinese = paintPage(PAGE, painted, { language: 'zh-CN' });
  assert.match(chinese, /<html lang="zh-CN">/);
  assert.match(chinese, /data-text-key="page.preview.pick">在左侧选择一个文件。/);
});

test('a language change redraws the words the script builds, not just the markup', () => {
  const PAGE = readFileSync(new URL('../src/ui.html', import.meta.url), 'utf8');
  assert.match(PAGE, /<script type="module" src="\/sdk\/i18n-client\.js"><\/script>/);
  assert.match(PAGE, /document\.addEventListener\('node-agent:language'/);
  assert.match(PAGE, /function relabel\(\)/);
  // The script reads its sentences from the resource the page carries, with the literal as fallback.
  assert.ok((PAGE.match(/globalThis\.nodeAgentI18n\?\.t\(/g) ?? []).length >= 1);
  assert.ok((PAGE.match(/t\('page\./g) ?? []).length >= 25);
});

test('the words travel with the package: node.i18n is the folder the build copies', () => {
  const i18n = loadResource(new URL('../dist/i18n/', import.meta.url));
  assert.ok(Object.keys(i18n.en ?? {}).length > 10, 'the built package carries English');
  assert.ok(Object.keys(i18n['zh-CN'] ?? {}).length > 10, 'the built package carries Chinese');
  assert.equal(PACKAGE.node.i18n, 'dist/i18n');
});
