// The page and the drawing travel beside the compiled code: a package that shipped only dist/*.js
// would hand the browser nothing to draw. markdown-it's browser bundle travels with them too: the
// node inlines it into the page, and a runtime that sandboxes its reads to this package must still
// find it beside the code rather than in whatever node_modules the install happened to hoist to.
import { copyFileSync, mkdirSync } from 'node:fs';
import { copyI18n } from '../../../scripts/copy-i18n.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
mkdirSync(`${root}dist`, { recursive: true });
for (const asset of ['ui.html', 'icon.svg']) {
  copyFileSync(`${root}src/${asset}`, `${root}dist/${asset}`);
}
const require = createRequire(import.meta.url);
for (const at of ['markdown-it/dist/markdown-it.min.js', 'markdown-it/dist/markdown-it.js']) {
  try {
    copyFileSync(require.resolve(at), `${root}dist/markdown-it.js`);
    break;
  } catch {
    // The next candidate may be the one this install ships.
  }
}
copyI18n(root);
