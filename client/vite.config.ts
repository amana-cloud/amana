import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';

/**
 * The app's Content-Security-Policy, as a meta element (docs/security.md): scripts only from the
 * app's own files, requests only to its own origin and the identity provider. A message's frame
 * (srcdoc) inherits it on top of its own, stricter one (html.ts): inline styles and the images a
 * message shows stay allowed for it. `services` are the origins of the services when the app is
 * served at an address of its own (VITE_API_URL, VITE_TIMU_URL): it calls them there.
 */
function contentSecurityPolicy(services: string[]): Plugin {
  let dev = false;
  return {
    name: 'amana-content-security-policy',
    configResolved(config) {
      dev = config.command === 'serve';
    },
    transformIndexHtml: {
      order: 'post',
      handler: () => {
        const policy = [
          "default-src 'self'",
          // The dev server adds an inline script (React's refresh preamble) and talks over a WebSocket.
          `script-src 'self' 'wasm-unsafe-eval'${dev ? " 'unsafe-inline'" : ''}`,
          "style-src 'self' 'unsafe-inline'",
          // Remote images of a message come through the API, as object URLs (MessageHtml).
          "img-src 'self' data: blob:",
          "media-src 'self' blob:",
          "font-src 'self' data:",
          ["connect-src 'self'", ...services, ...(dev ? ['http://issuerd.localhost:8592', 'ws:', 'wss:'] : [])].join(
            ' ',
          ),
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'self'",
        ].join('; ');
        return [
          {
            tag: 'meta',
            attrs: { 'http-equiv': 'Content-Security-Policy', content: policy },
            injectTo: 'head-prepend',
          },
        ];
      },
    },
  };
}

/** The origin of a service's address, if one is given. */
const originOf = (url: string | undefined) => (url ? [new URL(url).origin] : []);

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const services = [...new Set([...originOf(env.VITE_API_URL), ...originOf(env.VITE_TIMU_URL)])];
  return {
    plugins: [react(), tailwindcss(), contentSecurityPolicy(services)],
    // Only the administration's lazy chunk imports it: bundled up front, so the dev server does not
    // discover it on first open and reload the page.
    optimizeDeps: { include: ['@tanstack/react-query'], exclude: ['@matrix-org/matrix-sdk-crypto-wasm'] },
    server: {
      // The identity provider redirects back here: one fixed origin, allowed in its client settings.
      host: '127.0.0.1',
      port: 5317,
      strictPort: true,
      // The sync service from the root compose.yaml, served on our origin (no CORS): the backend
      // API, and the mail server's JMAP it relays.
      proxy: {
        '/jmap': { target: 'http://127.0.0.1:8590', changeOrigin: true },
        // TIMU_URL: another Timu than the stack's, such as one built from a branch, on its own database.
        '/timu': { target: process.env.TIMU_URL ?? 'http://127.0.0.1:8591', changeOrigin: true },
        '/api': { target: 'http://127.0.0.1:8590', changeOrigin: true },
      },
    },
  };
});
