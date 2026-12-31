// The two raster tiles a home screen asks for. `src/icon.svg` is the drawing the repository keeps — one
// text file, scalable, the only thing a person edits — but iOS puts a page *screenshot* on the tile when
// no PNG is named, and some launchers ignore a vector icon altogether, so the build also hands the
// browser `icon-192.png` and `icon-512.png`. Neither is committed (the repository keeps no binaries):
// they are drawn here, from the SVG, by whatever rasterizer this machine already has.
//
// Which is the whole problem this file solves: a build must not depend on a tool that may not be there.
// So the tools are probed in order — `rsvg-convert`, `magick` or `convert` (ImageMagick), `sips` (macOS),
// then a headless Chromium's screenshot — and when none of them manages it, the build says so and
// carries on with the SVG as its only tile. Nothing here installs a dependency, and nothing here can
// fail a build.
//
// `availableRasterizers`, `findRasterizer` and `rasterize` are exported because that promise is what the
// tests check: a PATH with nothing in it, a PATH with a stub in it, a stub that exits 0 and draws
// nothing — all of them can be handed to these functions without going anywhere near npm.
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';

/** The sizes the manifest names, in pixels: 192 is what a launcher asks for, 512 what a splash screen
 *  and a store listing want. Two entries, two files — nothing here guesses at a third. */
export const SIZES = [192, 512];

/** A headless Chromium draws the SVG in a window of the wanted size and screenshots it. The same flags
 *  for every build of it; `--default-background-color=00000000` hands back the drawing on transparent
 *  rather than on the browser's white, the way `rsvg-convert` and ImageMagick do. The drawing goes on
 *  an HTML page that stretches it to the window — a browser handed an SVG document draws it at the
 *  width and height its root names (24 units here), not stretched, so the screenshot would be a
 *  24-pixel mark in the corner of an otherwise empty tile. The page is a data: URL so nothing is
 *  written beside the PNG. */
const headless = (svg, out, size) => {
  const page =
    '<!doctype html><meta charset="utf-8">' +
    '<style>html,body{margin:0;height:100%}svg{display:block;width:100vw;height:100vh}</style>' +
    readFileSync(svg, 'utf8');
  return [
    '--headless',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--default-background-color=00000000',
    `--window-size=${size},${size}`,
    `--screenshot=${out}`,
    `data:text/html;charset=utf-8,${encodeURIComponent(page)}`,
  ];
};

/** ImageMagick reads an SVG at 96dpi over its own units, so a 24-unit drawing would be 24 pixels wide
 *  and then blown up; the density is what makes it render at the size asked for (4 pixels per unit), and
 *  the resize only makes that exact. */
const imagemagick = (svg, out, size) => [
  '-background',
  'none',
  '-density',
  String(size * 4),
  svg,
  '-resize',
  `${size}x${size}`,
  out,
];

/** The rasterizers, best first. `argv(svg, out, size)` is one whole run: every tool in the list writes
 *  the file it is handed and needs nothing else of us. `sips` is here because it is on every Mac, even
 *  though it has never read an SVG — `rasterize` believes a tool only once a file came out, so a `sips`
 *  that draws nothing costs one failed process and the next tool gets its turn. */
export const RASTERIZERS = [
  {
    tool: 'rsvg-convert',
    argv: (svg, out, size) => ['-w', String(size), '-h', String(size), '-o', out, svg],
  },
  { tool: 'magick', argv: imagemagick },
  { tool: 'convert', argv: imagemagick },
  {
    tool: 'sips',
    argv: (svg, out, size) => [
      '-s',
      'format',
      'png',
      '--resampleHeightWidth',
      String(size),
      String(size),
      svg,
      '--out',
      out,
    ],
  },
  { tool: 'chromium', argv: headless },
  { tool: 'chromium-browser', argv: headless },
  { tool: 'google-chrome', argv: headless },
  { tool: 'google-chrome-stable', argv: headless },
];

/** Where in this PATH the named tool is, or `undefined`. A directory does not count, and neither does a
 *  file nobody can execute: the probe asks the filesystem, not `which`, so it answers the same question
 *  without starting a process. */
function locate(tool, dirs) {
  for (const dir of dirs) {
    const bin = join(dir, tool.tool);
    try {
      if (!statSync(bin).isFile()) continue;
      accessSync(bin, constants.X_OK);
    } catch {
      continue;
    }
    return { ...tool, bin };
  }
  return undefined;
}

/** Chromium as Playwright caches it, beside the PATH: the dev container keeps one there and no
 *  `chromium` on PATH, which is exactly the machine this build otherwise leaves without a tile. */
function playwrightChromiums(env = process.env) {
  // No HOME, no cache: callers that pass a bare `{ PATH }` are asking what that PATH alone holds.
  if (!env.HOME) return [];
  const cache = join(env.HOME, '.cache', 'ms-playwright');
  if (!existsSync(cache)) return [];
  const found = [];
  for (const entry of readdirSync(cache)) {
    for (const dir of ['chrome-linux64', 'chrome-linux']) {
      const bin = join(cache, entry, dir, 'chrome');
      if (!existsSync(bin)) continue;
      found.push({ ...RASTERIZERS.find((tool) => tool.tool === 'chromium'), tool: 'playwright-chromium', bin });
    }
  }
  return found;
}

/** Every rasterizer this PATH has, in the order the list runs — so the caller can try them one after
 *  another and still know what it had to work with. Playwright's cached Chromium comes last, after
 *  every tool the machine put on PATH. */
export function availableRasterizers(env = process.env) {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  return [...RASTERIZERS.map((tool) => locate(tool, dirs)).filter(Boolean), ...playwrightChromiums(env)];
}

/** The first one of them, or `undefined` when this machine has none (which is not an error). */
export function findRasterizer(env = process.env) {
  return availableRasterizers(env)[0];
}

/** A file that is there and has something in it. */
function wrote(file) {
  try {
    return statSync(file).size > 0;
  } catch {
    return false;
  }
}

/** Draw `svg` at every size in `SIZES` into `outDir`, trying each tool this PATH has until one of them
 *  produces both files. Returns `{ tool, files }`, or `undefined` when nothing could — and then nothing is
 *  left behind: a half-written PNG that the manifest names is worse than no PNG at all. Never throws for
 *  a missing or useless tool; a tool that hangs is killed at `timeout` and counts as one that failed. */
export function rasterize(svg, outDir, { env = process.env, timeout = 20_000 } = {}) {
  mkdirSync(outDir, { recursive: true });
  for (const tool of availableRasterizers(env)) {
    const files = [];
    let ok = true;
    for (const size of SIZES) {
      const out = join(outDir, `icon-${size}.png`);
      files.push(out);
      const run = spawnSync(tool.bin, tool.argv(svg, out, size), { timeout, stdio: 'ignore' });
      if (run.error || run.status !== 0 || !wrote(out)) {
        ok = false;
        break;
      }
    }
    if (ok) return { tool: tool.tool, files };
    for (const file of files) {
      try {
        unlinkSync(file);
      } catch {
        // nothing was written, which is the common case here
      }
    }
  }
  return undefined;
}
