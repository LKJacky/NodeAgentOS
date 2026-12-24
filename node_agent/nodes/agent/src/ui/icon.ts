// A node's manifest carries its own `<svg>` drawing, or a data: URL. The page draws one as an
// `<img>` over a data: URL: an `<img>` runs nothing, while an inlined SVG would be part of this
// document with the page's own rights — the same rule the shell's glyph keeps.
const ICON_SVG = /^<svg[\s>]/;
const ICON_RUNS = /<script\b|[\s"'/]on[a-z]+\s*=|javascript:/i;
const ICON_DATA = /^data:image\/[a-z0-9.+-]+[;,]/i;

/** One manifest icon as an `<img src>` value, or '' when the string is not a drawing. */
export function iconUrl(icon: string | undefined): string {
  const drawing = (icon ?? '').trim();
  if (ICON_DATA.test(drawing)) return drawing;
  if (!ICON_SVG.test(drawing) || ICON_RUNS.test(drawing)) return '';
  // The drawing's bytes, base64 as a data: URL carries them — encoded to UTF-8 first, so a drawing
  // with a non-ASCII label in it survives the trip.
  let binary = '';
  for (const byte of new TextEncoder().encode(drawing)) binary += String.fromCharCode(byte);
  return 'data:image/svg+xml;base64,' + btoa(binary);
}
