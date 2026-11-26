import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // The identity provider redirects back here: one fixed origin, allowed in its client settings.
    host: '127.0.0.1',
    port: 5317,
    strictPort: true,
    // Mail server and backend API from the root docker-compose.yml, served on our origin (no CORS).
    proxy: {
      '/jmap': { target: 'http://127.0.0.1:8580', changeOrigin: true },
      '/api': { target: 'http://127.0.0.1:8590', changeOrigin: true },
    },
  },
});
