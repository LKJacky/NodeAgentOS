// The language the page is drawn in, as a React value: the SDK's browser half announces every change
// on `document` (`node-agent:language`), and every component that shows a sentence asks for it so a
// change redraws the words instead of leaving the old language on screen.
import { useSyncExternalStore } from 'react';

import { readerLocale } from './client.ts';

function subscribe(onChange: () => void): () => void {
  document.addEventListener('node-agent:language', onChange);
  return () => document.removeEventListener('node-agent:language', onChange);
}

/** The locale in force now; a component that calls it redraws on a language change. */
export function useLanguage(): string {
  return useSyncExternalStore(subscribe, readerLocale, () => 'en');
}
