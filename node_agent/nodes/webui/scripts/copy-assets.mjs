// The page and its installable shell travel beside the compiled code, and so do the shell's own
// words: the page is drawn from `dist/i18n` at startup (`node.i18n` names the same folder), so a
// build that left the folder behind is a node that will not start, not a shell in one language.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { copyI18n } from '../../../scripts/copy-i18n.mjs';
import { RASTERIZERS, rasterize } from '../../../scripts/png-icons.mjs';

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

// The two PNG tiles the manifest names, drawn from src/icon.svg beside the copy of it (see
// node_agent/scripts/png-icons.mjs): nobody commits a binary, so the build draws them with whichever
// rasterizer this machine has. A build must never fail over this — a machine with none of them keeps
// the SVG as its only tile — but the report matters: the manifest names those files and the worker's
// install fetches them, so until a machine with one of those tools runs the build, /icon-192.png and
// /icon-512.png answer 404.
try {
  const made = rasterize(`${root}src/icon.svg`, `${root}dist`);
  if (made) console.log(`copy-assets: drew ${made.files.join(' and ')} with ${made.tool}`);
  else {
    const tried = RASTERIZERS.map((tool) => tool.tool).join(', ');
    console.warn(
      `copy-assets: no rasterizer found (tried ${tried}), so icon-192.png and icon-512.png are ` +
        'missing — the manifest names them and the service worker caches them; the SVG is the only ' +
        'tile until one of those tools is installed.',
    );
  }
} catch (e) {
  console.warn(`copy-assets: could not draw the PNG tiles (${e.message}); the build carries on`);
}

copyI18n(root);
