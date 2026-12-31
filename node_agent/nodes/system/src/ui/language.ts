// The language the page is drawn in, as a React value: the SDK's browser half announces every change
// on `document` (`node-agent:language`), and every component that shows a sentence asks for it so a
// change redraws the words instead of leaving the old language on screen.
import { useEffect, useRef, useSyncExternalStore } from 'react';

import { readerLocale } from './client.ts';

function subscribe(onChange: () => void): () => void {
  document.addEventListener('node-agent:language', onChange);
  return () => document.removeEventListener('node-agent:language', onChange);
}

/** The locale in force now; a component that calls it redraws on a language change. */
export function useLanguage(): string {
  return useSyncExternalStore(subscribe, readerLocale, () => 'en');
}

/** Run `effect` on every language change after the first render — the component's own load covers
 *  the first one. The hook asks for the language too, so the caller redraws its sentences with it. */
export function useOnLanguageChange(effect: () => void | Promise<void>): void {
  const language = useLanguage();
  const first = useRef(true);
  const latest = useRef(effect);
  latest.current = effect;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    void latest.current();
  }, [language]);
}
