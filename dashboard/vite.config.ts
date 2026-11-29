import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * The dashboard is served by the runtime under /dashboard/, from the files this build writes to
 * dist/. While working on it, `npm run dev -w dashboard` serves it with live reload and passes the
 * JSON calls on to the runtime at AGENTSATWORK_URL, which must be set: the runtime's address is
 * its `dashboard.bind`, and there is no default to guess.
 */
export default defineConfig(({ command }) => {
  const runtime = process.env.AGENTSATWORK_URL;
  if (command === 'serve' && !runtime) {
    throw new Error('Set AGENTSATWORK_URL to the runtime\'s address, as in AGENTSATWORK_URL=http://127.0.0.1:5199 npm run dev -w dashboard');
  }
  return {
    base: '/dashboard/',
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    server: {
      proxy: runtime ? { '^/(jobs|people|settings|teampack|machine|healthz)(/|$)': { target: runtime, changeOrigin: true } } : undefined,
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
    },
  };
});
