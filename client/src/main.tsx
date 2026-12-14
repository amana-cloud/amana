import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/onest';
import './global.css';
import { preloadOnAdminPath } from './admin/lazy';
import { I18nProvider } from './i18n';
import { Root } from './Root';
import { loadSettings } from './settings';

// Sign-in redirects back to 127.0.0.1 (see vite.config.ts): stay on one origin so the session is found.
if (import.meta.env.DEV && location.hostname === 'localhost') {
  location.replace(location.href.replace('//localhost', '//127.0.0.1'));
}

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing #root element');
}

preloadOnAdminPath();

// The theme from the start: sign-in and loading screens too, not only once the app is open.
document.documentElement.dataset.theme = loadSettings().theme;

createRoot(root).render(
  <StrictMode>
    <I18nProvider>
      <Root />
    </I18nProvider>
  </StrictMode>,
);
