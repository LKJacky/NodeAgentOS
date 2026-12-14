import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';

// The SDK's browser half is a module the server drops into the head. It normally runs before this
// bundle; if a page without it is served (tests, a stripped shell), the app's English fallbacks are
// still complete. Calling applyResource here also covers a module order the browser chose differently.
const i18n = (
  globalThis as {
    nodeAgentI18n?: {
      applyResource?: (resource: unknown, root?: Document) => unknown;
      resourceFromDocument?: (root?: Document) => unknown;
    };
  }
).nodeAgentI18n;
if (i18n && typeof i18n.applyResource === 'function') {
  try {
    i18n.applyResource(i18n.resourceFromDocument?.() ?? null, document);
  } catch {
    // The resource is an enhancement; fall back to the English written on the app.
  }
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
