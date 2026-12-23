// The page is a React app, so the browser gets one bundle rather than a folder of modules: esbuild
// compiles `src/ui/main.tsx` and its stylesheet into `dist/`, beside the shell document the node hands
// out. Nothing is fetched from a CDN — the page has to work on a private bus with no internet.
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
mkdirSync(`${root}dist`, { recursive: true });

await build({
  entryPoints: [`${root}src/ui/main.tsx`, `${root}src/ui/app.css`],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  outdir: `${root}dist`,
  entryNames: 'ui',
  assetNames: 'ui-[name]',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' },
});
