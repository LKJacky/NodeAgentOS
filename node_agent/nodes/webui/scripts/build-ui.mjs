// Build the shell's React UI into one browser bundle. The HTML keeps the stylesheet and the static
// head; the app and its dependencies are bundled here so the page works on a private bus with no CDN.
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
mkdirSync(`${root}dist`, { recursive: true });

await build({
  entryPoints: [`${root}src/ui/main.tsx`],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  outfile: `${root}dist/webui.js`,
  minify: true,
  legalComments: 'none',
  define: { 'process.env.NODE_ENV': '"production"' },
});

// The opaque frame can only import modules already fetched through its private port.
await build({
  entryPoints: [`${root}src/panel-frame.js`],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  outfile: `${root}dist/panel-frame.js`,
  legalComments: 'inline',
});
