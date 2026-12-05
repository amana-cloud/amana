// A timed-out chunk is cached as a failed import for this document. A fresh
// document gets a new module map. Limit automatic reloads across attempts.
const retryKey = 'amana-module-retry';
let recovering = false;
function recover() {
  if (recovering) {
    return;
  }
  recovering = true;
  const key = retryKey + location.pathname;
  try {
    const previous = Number(sessionStorage.getItem(key));
    if (Date.now() - previous > 120_000) {
      sessionStorage.setItem(key, String(Date.now()));
      location.reload();
      return;
    }
  } catch {
    // When storage is unavailable, leave the retry to the person.
  }
  const fallback = document.querySelector<HTMLTemplateElement>('#load-failed');
  if (fallback) {
    document.body.replaceChildren(fallback.content.cloneNode(true));
  }
}

window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  recover();
});

import('./main').catch(recover);
