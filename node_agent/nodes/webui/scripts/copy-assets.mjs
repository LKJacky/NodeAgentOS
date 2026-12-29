// The page and its installable shell travel beside the compiled code, and so do the shell's own
// words: the page is drawn from `dist/i18n` at startup (`node.i18n` names the same folder), so a
// build that left the folder behind is a node that will not start, not a shell in one language.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { copyI18n } from '../../../scripts/copy-i18n.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
mkdirSync(`${root}dist`, { recursive: true });
const assets = [
  'webui.html',
  'divkit.html',
  'icon.svg',
  'manifest.webmanifest',
  'sw.js',
  'events-client.js',
  'events-broker.js',
  'events-shared-worker.js',
  'panel-host.js',
];
for (const asset of assets) {
  copyFileSync(`${root}src/${asset}`, `${root}dist/${asset}`);
}

// DivKit's browser build and stylesheet are served from this node's own origin. The wrapper page
// must work on a private bus, so these are assets beside the shell rather than a CDN URL.
const require = createRequire(import.meta.url);
mkdirSync(`${root}dist/divkit`, { recursive: true });
copyFileSync(
  require.resolve('@divkitframework/divkit/dist/browser/client.js'),
  `${root}dist/divkit/client.js`,
);
copyFileSync(
  require.resolve('@divkitframework/divkit/dist/client.css'),
  `${root}dist/divkit/client.css`,
);

copyI18n(root);
