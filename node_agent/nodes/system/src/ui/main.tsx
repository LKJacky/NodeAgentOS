// The page's entry: mount the app into the one element the shell document carries. Everything the
// page draws is React from here on; the shell owns the head, the words and the bundle tags.
import { createRoot } from 'react-dom/client';

import { App } from './App.tsx';

const host = document.getElementById('root');

if (host !== null) createRoot(host).render(<App />);
