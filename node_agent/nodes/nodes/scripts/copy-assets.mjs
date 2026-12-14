import { copyFileSync, cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
copyFileSync(join(root, 'src', 'ui.html'), join(root, 'dist', 'ui.html'));
copyFileSync(join(root, 'src', 'icon.svg'), join(root, 'dist', 'icon.svg'));
// `node.i18n` is `dist/i18n`: the manifest labels are read from the packed package, not from `src`.
cpSync(join(root, 'src', 'i18n'), join(root, 'dist', 'i18n'), { recursive: true });
