import { useEffect, type RefObject } from 'react';

/** Grows a text box with what is typed into it, up to the `max-height` the stylesheet gives it — 140px
 *  here, and `min(140px, 30dvh)` on a phone. `auto` first, so a line taken away shortens the box
 *  again, and an empty box goes back to the stylesheet's one line and its `min-height`. The page's
 *  hand-written script did this before the sheet was given to React; it was lost in the move, and a
 *  long line stayed one line and scrolled out of sight instead of opening the box. */
export function growText(box: HTMLTextAreaElement | null): void {
  if (box === null) return;
  box.style.height = 'auto';
  if (!box.isConnected) return;
  if (box.value === '') {
    box.style.height = ''; // empty: the stylesheet's one line (and its min-height) is the truth
    return;
  }
  const cap = Number.parseFloat(getComputedStyle(box).maxHeight);
  const wanted = Number.isFinite(cap) ? Math.min(box.scrollHeight, cap) : box.scrollHeight;
  box.style.height = `${wanted}px`;
}

/** Grows `box` on every change to `value`, and measures again when the window changes size: the cap
 *  is a share of the screen on a phone, so the keyboard opening, the URL bar collapsing or the phone
 *  turning all change how tall the box may be. */
export function useGrowText(box: RefObject<HTMLTextAreaElement | null>, value: string): void {
  useEffect(() => {
    growText(box.current);
  }, [box, value]);
  useEffect(() => {
    const regrow = () => growText(box.current);
    window.addEventListener('resize', regrow);
    window.addEventListener('orientationchange', regrow);
    window.visualViewport?.addEventListener('resize', regrow);
    return () => {
      window.removeEventListener('resize', regrow);
      window.removeEventListener('orientationchange', regrow);
      window.visualViewport?.removeEventListener('resize', regrow);
    };
  }, [box]);
}
