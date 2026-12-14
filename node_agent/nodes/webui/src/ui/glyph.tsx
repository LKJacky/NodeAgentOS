// A node's manifest carries its own <svg> drawing. The shell draws what it is handed and keeps no
// pictures of its own: the string is checked, then encoded into an <img> over a data: URL. An <img>
// runs nothing, while an inlined SVG would be part of this document with the page's own rights.
const IS_SVG = /^<svg[\s>]/;
const RUNS = /<script\b|[\s"'/]on[a-z]+\s*=|javascript:/i;

// The drawing's bytes, base64 as a data: URL carries them. Encoded to UTF-8 first, so a drawing with
// a non-ASCII label in it survives the trip — btoa alone only takes Latin-1.
function dataUrl(svg: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(svg)) binary += String.fromCharCode(byte);
  return 'data:image/svg+xml;base64,' + btoa(binary);
}

export function Glyph({ drawing }: { drawing?: string }) {
  if (typeof drawing !== 'string') return null;
  const svg = drawing.trim();
  if (!IS_SVG.test(svg) || RUNS.test(svg)) return null;
  return (
    <span className="ico" aria-hidden="true">
      <img alt="" src={dataUrl(svg)} />
    </span>
  );
}
